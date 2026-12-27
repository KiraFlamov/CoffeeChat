package port

import (
	"net/url"
	"strings"
)

// Restrict both storage and delivery to canonical subscription origins.
func PushHost(host string) bool {
	switch host {
	case "wns2-bn3p.notify.windows.com", "wns2-am3p.notify.windows.com", "web.push.apple.com":
		return true
	}
	return false
}
func ValidPushEndpoint(endpoint string) bool {
	if len(endpoint) > 4096 || strings.ContainsAny(endpoint, "#\\") {
		return false
	}
	u, err := url.Parse(endpoint)
	return err == nil && u.Scheme == "https" && u.User == nil && PushHost(u.Host) && len(u.Path) > 1 && u.String() == endpoint
}
