# Build from the repository root:
#   docker build -t device-test-log:local .
FROM golang:1.22-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY server ./server
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /out/device-test-log-server ./server

FROM alpine:3.20
RUN apk add --no-cache ca-certificates \
 && adduser -D -H -u 65532 appuser
COPY --from=build /out/device-test-log-server /usr/local/bin/device-test-log-server
COPY index.html device-test-log.html sw.js manifest.webmanifest sync-logic.js /srv/
COPY icons/ /srv/icons/
USER 65532:65532
ENV ADDR=:8080 \
    STATIC_DIR=/srv
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/device-test-log-server"]
