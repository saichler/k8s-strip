package tests

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	jsonpatch "gopkg.in/evanphx/json-patch.v4"
	admissionv1 "k8s.io/api/admission/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"

	"github.com/saichler/k8s-strip/go/strip/admission"
)

const webhookHost = "k8s-strip-webhook.k8s-strip.svc"

// webhook runs the real handler over HTTPS with the app's own certificate.
type webhook struct {
	t      *testing.T
	url    string
	client *http.Client
	seen   []string
}

func startWebhook(t *testing.T) *webhook {
	t.Helper()
	identity, err := admission.NewIdentity(webhookHost)
	if err != nil {
		t.Fatal(err)
	}
	hook := &webhook{t: t}
	mux := http.NewServeMux()
	mux.Handle("POST "+admission.MutatePath, admission.NewHandler(func(name string) { hook.seen = append(hook.seen, name) }))
	server := httptest.NewUnstartedServer(mux)
	server.TLS = identity.ServerConfig()
	server.StartTLS()
	t.Cleanup(server.Close)

	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(identity.CABundle) {
		t.Fatal("CA bundle is not valid PEM")
	}
	hook.url = server.URL + admission.MutatePath
	hook.client = &http.Client{Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: roots, ServerName: webhookHost},
	}}
	return hook
}

func (h *webhook) send(request *admissionv1.AdmissionRequest) *admissionv1.AdmissionResponse {
	h.t.Helper()
	review := &admissionv1.AdmissionReview{
		TypeMeta: metav1.TypeMeta{APIVersion: "admission.k8s.io/v1", Kind: "AdmissionReview"},
		Request:  request,
	}
	body, err := json.Marshal(review)
	if err != nil {
		h.t.Fatal(err)
	}
	resp, err := h.client.Post(h.url, "application/json", bytes.NewReader(body))
	if err != nil {
		h.t.Fatal(err)
	}
	defer resp.Body.Close()
	answer := &admissionv1.AdmissionReview{}
	if err := json.NewDecoder(resp.Body).Decode(answer); err != nil {
		h.t.Fatal(err)
	}
	if answer.Kind != "AdmissionReview" || answer.Response.UID != request.UID {
		h.t.Fatalf("answer does not match the request: %+v", answer)
	}
	return answer.Response
}

// admit sends a pod and returns it with the patch applied, as Kubernetes would.
func (h *webhook) admit(pod *corev1.Pod) *corev1.Pod {
	h.t.Helper()
	raw, err := json.Marshal(pod)
	if err != nil {
		h.t.Fatal(err)
	}
	response := h.send(&admissionv1.AdmissionRequest{
		UID: "uid-1", Kind: metav1.GroupVersionKind{Version: "v1", Kind: "Pod"}, Namespace: "demo",
		Operation: admissionv1.Create, Object: runtime.RawExtension{Raw: raw},
	})
	if !response.Allowed {
		h.t.Fatalf("pod refused: %+v", response.Result)
	}
	if response.Patch == nil {
		return pod
	}
	patch, err := jsonpatch.DecodePatch(response.Patch)
	if err != nil {
		h.t.Fatal(err)
	}
	patched, err := patch.Apply(raw)
	if err != nil {
		h.t.Fatalf("patch %s does not apply: %v", response.Patch, err)
	}
	result := &corev1.Pod{}
	if err := json.Unmarshal(patched, result); err != nil {
		h.t.Fatal(err)
	}
	return result
}

func quantities(pairs ...string) corev1.ResourceList {
	list := corev1.ResourceList{}
	for i := 0; i < len(pairs); i += 2 {
		list[corev1.ResourceName(pairs[i])] = resource.MustParse(pairs[i+1])
	}
	return list
}

func podWith(containers ...corev1.Container) *corev1.Pod {
	return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "p"}, Spec: corev1.PodSpec{Containers: containers}}
}

func TestStripsCPUAndMemoryEverywhereAndKeepsTheRest(t *testing.T) {
	hook := startWebhook(t)
	always := corev1.ContainerRestartPolicyAlways
	full := corev1.ResourceRequirements{
		Requests: quantities("cpu", "4", "memory", "8Gi", "ephemeral-storage", "1Gi"),
		Limits:   quantities("cpu", "4", "memory", "8Gi", "nvidia.com/gpu", "1"),
	}
	onlyCompute := corev1.ResourceRequirements{Requests: quantities("cpu", "1"), Limits: quantities("memory", "1Gi")}
	pod := podWith(corev1.Container{Name: "a", Resources: full}, corev1.Container{Name: "b", Resources: onlyCompute})
	pod.Spec.InitContainers = []corev1.Container{
		{Name: "init", Resources: full}, {Name: "sidecar", RestartPolicy: &always, Resources: onlyCompute},
	}
	pod.Spec.Resources = &corev1.ResourceRequirements{Requests: quantities("cpu", "6", "memory", "9Gi")}

	got := hook.admit(pod)
	for _, container := range append(got.Spec.InitContainers, got.Spec.Containers...) {
		for _, list := range []corev1.ResourceList{container.Resources.Requests, container.Resources.Limits} {
			if _, ok := list["cpu"]; ok {
				t.Errorf("%s still has cpu: %v", container.Name, list)
			}
			if _, ok := list["memory"]; ok {
				t.Errorf("%s still has memory: %v", container.Name, list)
			}
		}
	}
	if len(got.Spec.Resources.Requests) != 0 {
		t.Errorf("pod-level requests remain: %v", got.Spec.Resources.Requests)
	}
	for _, container := range []corev1.Container{got.Spec.Containers[0], got.Spec.InitContainers[0]} {
		if len(container.Resources.Requests) != 1 || len(container.Resources.Limits) != 1 {
			t.Errorf("%s: other resources must be kept: %+v", container.Name, container.Resources)
		}
	}
	if len(got.Labels)+len(got.Annotations) != 0 {
		t.Error("nothing may be added to the pod")
	}
	if len(hook.seen) != 1 || hook.seen[0] != "p" {
		t.Errorf("observer saw %v", hook.seen)
	}
}

func TestPodWithNothingToStripIsUnchanged(t *testing.T) {
	pod := podWith(corev1.Container{Name: "a", Args: []string{"-Xmx1g"}, Resources: corev1.ResourceRequirements{
		Requests: quantities("ephemeral-storage", "1Gi")}})
	if got := startWebhook(t).admit(pod); !reflect.DeepEqual(got, pod) {
		t.Errorf("pod changed: %+v", got)
	}
}

func TestHugePagesPodKeepsItsResources(t *testing.T) {
	resources := corev1.ResourceRequirements{Limits: quantities("memory", "1Gi", "hugepages-2Mi", "64Mi")}
	pod := podWith(corev1.Container{Name: "a", Resources: resources, Args: []string{"java", "-Xms1g"}})
	got := startWebhook(t).admit(pod)
	if len(got.Spec.Containers[0].Resources.Limits) != 2 {
		t.Errorf("resources changed: %+v", got.Spec.Containers[0].Resources)
	}
	if !reflect.DeepEqual(got.Spec.Containers[0].Args, []string{"java"}) {
		t.Errorf("-Xms must still be removed: %v", got.Spec.Containers[0].Args)
	}
}

func TestRemovesXmsFromText(t *testing.T) {
	hook := startWebhook(t)
	cases := []struct{ in, want string }{
		{"-Xms4g -Xmx8g", "-Xmx8g"},
		{"-Xmx8g -Xms4g", "-Xmx8g"},
		{"-Xmx8g -Xms4g -XX:+UseG1GC", "-Xmx8g -XX:+UseG1GC"},
		{"-Xms4g", ""},
		{"-Xms1g -Xms2g -Xmx3g", "-Xmx3g"},
		{"exec java -Xms${HEAP}m -Xmx1g -jar a.jar", "exec java -Xmx1g -jar a.jar"},
		{"java -Xms$HEAP -jar a.jar", "java -jar a.jar"},
		{"java -Xms$(HEAP) -jar a.jar", "java -jar a.jar"},
		{"java -Xms$((MEM / 2))m -jar a.jar", "java -jar a.jar"},
		{`java -Xms"$HEAP" -jar a.jar`, "java -jar a.jar"},
		{`java "-Xms4g" "-Xmx8g" App`, `java "-Xmx8g" App`},
		{`JAVA_OPTS="-Xms4g" java App`, "JAVA_OPTS= java App"},
		{"JAVA_OPTS=-Xms4g java App", "JAVA_OPTS= java App"},
		{`export OPTS="-Xms4g -Xmx8g"`, `export OPTS="-Xmx8g"`},
		{`export OPTS='-Xmx8g -Xms4g'; run`, `export OPTS='-Xmx8g'; run`},
		{`java ${OPTS:--Xms4g -Xmx8g} App`, `java ${OPTS:--Xmx8g} App`},
		{"java \\\n  -Xms4g \\\n  -Xmx8g \\\n  App", "java \\\n  \\\n  -Xmx8g \\\n  App"},
		{"-Xmx8g -XX:MaxMetaspaceSize=1g", "-Xmx8g -XX:MaxMetaspaceSize=1g"},
		{"foo-Xms4g", "foo-Xms4g"},
	}
	for _, c := range cases {
		pod := podWith(corev1.Container{Name: "a", Env: []corev1.EnvVar{{Name: "FIRST", Value: "x"}, {Name: "OPTS", Value: c.in}}})
		got := hook.admit(pod).Spec.Containers[0].Env
		if len(got) != 2 || got[1].Value != c.want {
			t.Errorf("%q\n got  %q\n want %q", c.in, got[1].Value, c.want)
		}
	}
}

func TestRemovesXmsFromCommandAndArgs(t *testing.T) {
	hook := startWebhook(t)
	cases := []struct {
		name                  string
		command, args         []string
		wantCommand, wantArgs []string
	}{
		{"own argument", []string{"java", "-Xms4g", "-Xmx8g"}, []string{"-jar", "a.jar"}, []string{"java", "-Xmx8g"}, []string{"-jar", "a.jar"}},
		{"several", nil, []string{"-Xms1g", "-Xms2g", "App"}, nil, []string{"App"}},
		{"shell string", []string{"sh", "-c"}, []string{"java -Xms4g App"}, []string{"sh", "-c"}, []string{"java App"}},
		{"args vanish, command set", []string{"java"}, []string{"-Xms4g"}, []string{"java"}, nil},
		{"only argument, no command", nil, []string{"-Xms4g"}, nil, []string{"-Xms4g"}},
		{"empty argument kept", []string{"java", "", "-Xms4g"}, nil, []string{"java", ""}, nil},
	}
	for _, c := range cases {
		got := hook.admit(podWith(corev1.Container{Name: "a", Command: c.command, Args: c.args})).Spec.Containers[0]
		if !reflect.DeepEqual(got.Command, c.wantCommand) || !reflect.DeepEqual(got.Args, c.wantArgs) {
			t.Errorf("%s: command %q args %q", c.name, got.Command, got.Args)
		}
	}
}

func TestRefusesWhatItCannotUnderstand(t *testing.T) {
	hook := startWebhook(t)
	podKind := metav1.GroupVersionKind{Version: "v1", Kind: "Pod"}
	requests := map[string]*admissionv1.AdmissionRequest{
		"not a pod":    {UID: "1", Kind: metav1.GroupVersionKind{Version: "v1", Kind: "Service"}, Operation: admissionv1.Create},
		"not a create": {UID: "2", Kind: podKind, Operation: admissionv1.Update},
		"no object":    {UID: "3", Kind: podKind, Operation: admissionv1.Create},
	}
	for name, request := range requests {
		response := hook.send(request)
		if response.Allowed || response.Result.Message == "" {
			t.Errorf("%s: must be refused with a message: %+v", name, response)
		}
	}
	resp, err := hook.client.Post(hook.url, "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("empty review: HTTP %d", resp.StatusCode)
	}
}
