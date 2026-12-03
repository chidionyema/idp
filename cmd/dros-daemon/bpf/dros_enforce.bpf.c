// cmd/dros-daemon/bpf/dros_enforce.bpf.c
// Layer 4: DROS eBPF Enforcement Engine
// Kernel-space BPF LSM hook that intercepts socket_connect syscalls.
// Blocks direct agent egress; only loopback:8080 (elpis-proxy) is permitted.
// Revocation is instantaneous: kernel atomically marks PID as REVOKED -> next syscall returns -EPERM.
//
// Compile on a node with kernel headers:
//   clang -g -O2 -target bpf -D__TARGET_ARCH_x86 \
//     -I/usr/include/x86_64-linux-gnu \
//     -I/usr/include/linux \
//     -I/usr/include/asm-generic \
//     -c bpf/dros_enforce.bpf.c -o /opt/dros/dros_enforce.bpf.o
//
// Requires: kernel CONFIG_BPF_LSM=y, BPF JIT enabled.

#include <uapi/linux/bpf.h>
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_endian.h>
#include <linux/socket.h>
#include <linux/in.h>
#include <linux/uio.h>

#define EPERM 1
#define AF_UNIX 1
#define AF_INET 2
#define AF_INET6 10
#define AF_NETLINK 16

struct sockaddr_in6_min {
    __u16 sin6_family;
    __u16 sin6_port;
    __u32 sin6_flowinfo;
    __u32 sin6_addr[4];
    __u32 sin6_scope_id;
};

// Minimal struct socket definition (compatible with kernel's net/sock.h).
// We only declare what we need to satisfy the compiler.
// The kernel BPF verifier handles the actual type checking.
struct socket {
    int type;
    unsigned long flags;
};

// LPM Trie: subnets allowed for direct egress (beyond elpis-proxy loopback).
struct ipv4_lpm_key {
    __u32 prefixlen;
    __u32 data;
};

struct {
    __uint(type, BPF_MAP_TYPE_LPM_TRIE);
    __type(key, struct ipv4_lpm_key);
    __type(value, __u8);
    __uint(max_entries, 1024);
    __uint(map_flags, BPF_F_NO_PREALLOC);
} allowed_ipv4_subnets SEC(".maps");

// Hash map: PID -> Status
//   0 = Unknown (not an agent process) -> ALLOW
//   1 = Active (agent process) -> ALLOW only loopback:8080 + registered subnets
//   2 = Revoked -> DENY immediately (-EPERM)
struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __type(key, __u32);
    __type(value, __u8);
    __uint(max_entries, 32768);
} agent_process_status SEC(".maps");

// Policy flags array (key 0):
//   0 = enforce registered active/revoked agents (compatible mode)
//   1 = strict default-deny for unknown non-system processes (#8336)
struct {
    __uint(type, BPF_MAP_TYPE_ARRAY);
    __type(key, __u32);
    __type(value, __u8);
    __uint(max_entries, 4);
} dros_policy_flags SEC(".maps");

// LSM hook: security_socket_connect
// Returns: 0 = ALLOW, -EPERM = DENY.
SEC("lsm/socket_connect")
int BPF_PROG(dros_socket_connect,
              struct socket *sock,
              struct sockaddr *address,
              int addrlen) {
    __u64 pid_tgid = bpf_get_current_pid_tgid();
    __u32 pid = (__u32)(pid_tgid >> 32);

    // 1. Check revocation status: if REVOKED, die immediately.
    __u8 *status = bpf_map_lookup_elem(&agent_process_status, &pid);
    if (status && *status == 2) {
        return -EPERM;
    }

    if (!address) {
        return -EPERM;
    }

    // 2. Allow ONLY explicit local IPC families (AF_UNIX for SPIRE agent, AF_NETLINK).
    // Never wildcard non-IPv4 families (closes AF_INET6 egress bypass, #8336).
    __u16 family = address->sa_family;
    if (family == AF_UNIX || family == AF_NETLINK) {
        return 0;
    }

    // Determine whether this process is subject to DROS egress confinement:
    // active agent (status == 1) OR unknown process when strict default-deny flag is armed.
    __u32 flag_key = 0;
    __u8 *strict_flag = bpf_map_lookup_elem(&dros_policy_flags, &flag_key);
    int confined = (status && *status == 1) || (!status && strict_flag && *strict_flag == 1);

    // 3. Enforce IPv6 (AF_INET6): only IPv6 loopback (::1) port 8080 (elpis-proxy) is allowed.
    if (family == AF_INET6) {
        if (!confined) {
            return 0;
        }
        if (addrlen < (int)sizeof(struct sockaddr_in6_min)) {
            return -EPERM;
        }
        struct sockaddr_in6_min *addr6 = (struct sockaddr_in6_min *)address;
        __u16 port6 = __builtin_bswap16(addr6->sin6_port);
        // ::1 in network byte order: words 0,1,2 == 0, word 3 == htonl(1) (0x01000000 LE)
        if (port6 == 8080 &&
            addr6->sin6_addr[0] == 0 &&
            addr6->sin6_addr[1] == 0 &&
            addr6->sin6_addr[2] == 0 &&
            addr6->sin6_addr[3] == bpf_htonl(1)) {
            return 0;
        }
        return -EPERM;
    }

    // 4. Refuse any unknown/unexpected network address family for confined processes.
    if (family != AF_INET) {
        return confined ? -EPERM : 0;
    }

    // 5. Get IPv4 destination from sockaddr_in.
    struct sockaddr_in *addr_in = (struct sockaddr_in *)address;
    __u32 dest_ip = addr_in->sin_addr.s_addr;
    __u16 dest_port = __builtin_bswap16(addr_in->sin_port);

    // 6. Allow loopback:8080 (elpis-signing-proxy, mandatory egress path).
    // 127.0.0.1 in little-endian: 0x0100007F.
    if (dest_ip == 0x0100007F && dest_port == 8080) {
        return 0;
    }

    // 7. Confined process (active agent or strict default-deny): deny non-allowlisted egress.
    if (confined) {
        struct ipv4_lpm_key key = {
            .prefixlen = 32,
            .data = dest_ip,
        };
        __u8 *allowed = bpf_map_lookup_elem(&allowed_ipv4_subnets, &key);
        if (!allowed) {
            return -EPERM;
        }
    }

    return 0;
}

char LICENSE[] SEC("license") = "GPL";
