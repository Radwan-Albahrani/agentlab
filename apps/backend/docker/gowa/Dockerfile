# agentlab's WhatsApp bridge: upstream's own image with only its program replaced by one that also has WhatsApp's events
# (README.md). The source is the exact commit that image was built from; Go checks every module against go.sum.
ARG GOWA_IMAGE
ARG GOWA_COMMIT
ARG GO_IMAGE=golang:1.27.5-alpine3.25@sha256:116c17d8c68fa18fe4d06e6701246279c4640780f2b45d91282fa33b3bc8e3b1

FROM ${GO_IMAGE} AS build
# a newer upstream may ask for a newer Go, which Go then fetches and checks itself
ENV GOTOOLCHAIN=auto CGO_ENABLED=1
RUN apk add --no-cache gcc musl-dev patch
ARG GOWA_COMMIT
ADD https://github.com/aldinokemal/go-whatsapp-web-multidevice.git#${GOWA_COMMIT} /upstream
COPY apps/backend/docker/gowa/hooks.patch /hooks.patch
COPY apps/backend/docker/gowa/src /upstream/src
RUN cd /upstream && patch -p1 -F0 < /hooks.patch
WORKDIR /upstream/src
# apart from the build: a failed download is the network's doing, a failed build the patch's (the update holds that pin)
RUN go mod download && go mod verify
RUN go build -mod=readonly -trimpath -ldflags="-w -s" -o /out/whatsapp

FROM ${GOWA_IMAGE}
COPY --from=build /out/whatsapp /app/whatsapp
# a program that does not start here must not become the bridge
RUN ["/app/whatsapp", "rest", "--help"]
