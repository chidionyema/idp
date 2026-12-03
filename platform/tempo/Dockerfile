FROM rust:1-slim AS build
WORKDIR /src
COPY . .
RUN cargo build --release -p tempo-estate

FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/tempo-estate /usr/local/bin/tempo-estate
COPY config /opt/tempo/config
WORKDIR /var/lib/tempo
EXPOSE 8080
VOLUME ["/var/lib/tempo"]
ENTRYPOINT ["tempo-estate", "/opt/tempo/config/tempo.docker.json"]
