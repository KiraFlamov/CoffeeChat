package port

import "testing"

func TestObservedPushOrigins(t *testing.T) {
	for _, host := range []string{"wns2-bn3p.notify.windows.com", "wns2-am3p.notify.windows.com", "web.push.apple.com"} {
		if !ValidPushEndpoint("https://"+host+"/test?token=sample") ||
			ValidPushEndpoint("https://"+host+".example.org/test") ||
			ValidPushEndpoint("https://other."+host+"/test") {
			t.Errorf("unexpected origin check for %s", host)
		}
	}
}
