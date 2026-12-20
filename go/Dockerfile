# golang:1.26
FROM golang@sha256:32e4116251cf38ec753a68834050bf4c973d3fd6678ffc02a0d932d1bcd4b0f3 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY main.go ./
COPY strip ./strip
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /k8s-strip .

# gcr.io/distroless/static-debian12:nonroot
FROM gcr.io/distroless/static-debian12@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /k8s-strip /k8s-strip
ENTRYPOINT ["/k8s-strip"]
