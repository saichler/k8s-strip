package admission

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"time"
)

const (
	certLifetime = 10 * 365 * 24 * time.Hour
	// clockSkew tolerates an API server whose clock is slightly behind.
	clockSkew    = time.Hour
	serialBits   = 128
	pemBlockType = "CERTIFICATE"
)

// Identity is a self-signed certificate that lives only in memory. A new one is
// created at every start, so there is no key to store or to rotate.
type Identity struct {
	Certificate tls.Certificate
	// CABundle is what a client needs to trust the certificate.
	CABundle []byte
}

// NewIdentity creates a certificate that is valid for the given DNS names.
func NewIdentity(dnsNames ...string) (*Identity, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("cannot generate the TLS key: %w", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), serialBits))
	if err != nil {
		return nil, fmt.Errorf("cannot generate the certificate serial number: %w", err)
	}
	template := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "k8s-strip"},
		DNSNames:              dnsNames,
		IPAddresses:           []net.IP{net.IPv4(127, 0, 0, 1)},
		NotBefore:             time.Now().Add(-clockSkew),
		NotAfter:              time.Now().Add(certLifetime),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return nil, fmt.Errorf("cannot create the TLS certificate: %w", err)
	}
	return &Identity{
		Certificate: tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key},
		CABundle:    pem.EncodeToMemory(&pem.Block{Type: pemBlockType, Bytes: der}),
	}, nil
}

// ServerConfig returns the TLS configuration for a server with this identity.
func (i *Identity) ServerConfig() *tls.Config {
	return &tls.Config{Certificates: []tls.Certificate{i.Certificate}, MinVersion: tls.VersionTLS12}
}
