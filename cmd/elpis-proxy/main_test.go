package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestServeHTTPBindsParentActionInsideSignedEnvelope(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("keygen: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatalf("marshal pkcs8: %v", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	keyFile := filepath.Join(t.TempDir(), "ed25519.key")
	if err := os.WriteFile(keyFile, pemBytes, 0o600); err != nil {
		t.Fatalf("write key: %v", err)
	}
	t.Setenv("QUAD_LEDGER_OPTIONAL", "1")
	t.Setenv("QUAD_NATS_URL", "")

	var gotSig, gotTs, gotDigest, gotParent, gotAction string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotSig = r.Header.Get("X-Agent-Signature")
		gotTs = r.Header.Get("X-Agent-Timestamp")
		gotDigest = r.Header.Get("X-Agent-Payload-Digest")
		gotParent = r.Header.Get("X-Agent-Parent-Action")
		gotAction = r.Header.Get("X-Agent-Action-Id")
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	proxy, err := NewSigningProxy(keyFile, "urn:meridian:agent:test", "sess-1", upstream.URL)
	if err != nil {
		t.Fatalf("NewSigningProxy: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/v1/actions", strings.NewReader(`{"op":"test"}`))
	req.Header.Set("X-Agent-Parent-Action", "parent-action-abc123")
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if gotAction == "" {
		t.Fatal("expected non-empty X-Agent-Action-Id")
	}
	if gotParent != "parent-action-abc123" {
		t.Fatalf("expected signed X-Agent-Parent-Action propagated, got %q", gotParent)
	}

	sigBytes, err := base64.StdEncoding.DecodeString(gotSig)
	if err != nil {
		t.Fatalf("decode sig: %v", err)
	}
	wantCanonical := BuildCanonicalString(
		http.MethodPost,
		"/v1/actions",
		gotTs,
		gotDigest,
		"urn:meridian:agent:test",
		"sess-1",
		"parent-action-abc123",
	)
	if !ed25519.Verify(pub, []byte(wantCanonical), sigBytes) {
		t.Fatal("signature did not verify over canonical envelope including ParentActionID")
	}

	tamperedCanonical := BuildCanonicalString(
		http.MethodPost,
		"/v1/actions",
		gotTs,
		gotDigest,
		"urn:meridian:agent:test",
		"sess-1",
		"forged-parent-xyz",
	)
	if ed25519.Verify(pub, []byte(tamperedCanonical), sigBytes) {
		t.Fatal("mutating ParentActionID must invalidate Ed25519 signature")
	}
}

func TestDrosBpfClosesIPv6AndDefaultDenyBypass(t *testing.T) {
	srcBytes, err := os.ReadFile(filepath.Join("..", "dros-daemon", "bpf", "dros_enforce.bpf.c"))
	if err != nil {
		t.Fatalf("read dros_enforce.bpf.c: %v", err)
	}
	src := string(srcBytes)
	if !strings.Contains(src, "AF_INET6") {
		t.Fatal("dros_enforce.bpf.c must explicitly enforce AF_INET6 instead of allowing all non-IPv4 sockets")
	}
	if !strings.Contains(src, "AF_UNIX") {
		t.Fatal("dros_enforce.bpf.c must allowlist AF_UNIX explicitly instead of wildcarding non-IPv4")
	}
	if !strings.Contains(src, "dros_policy_flags") {
		t.Fatal("dros_enforce.bpf.c must support strict default-deny for unknown processes via dros_policy_flags")
	}
}
