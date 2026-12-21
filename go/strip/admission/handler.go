package admission

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"

	admissionv1 "k8s.io/api/admission/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const (
	// MutatePath is the webhook's URL path.
	MutatePath = "/mutate"
	// maxReviewBytes leaves room for the largest object the API server accepts.
	maxReviewBytes = 8 << 20
)

// Handler answers AdmissionReview requests for pod creation.
type Handler struct {
	observe func(podName string)
}

// NewHandler creates the webhook handler. observe is called with the name of
// every pod the webhook is asked about.
func NewHandler(observe func(podName string)) *Handler {
	return &Handler{observe: observe}
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	review := &admissionv1.AdmissionReview{}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxReviewBytes)).Decode(review); err != nil {
		http.Error(w, "invalid AdmissionReview: "+err.Error(), http.StatusBadRequest)
		return
	}
	if review.Request == nil {
		http.Error(w, "invalid AdmissionReview: no request", http.StatusBadRequest)
		return
	}
	response, err := h.review(review.Request)
	if err != nil {
		slog.Error("pod refused", "namespace", review.Request.Namespace, "error", err)
		response = &admissionv1.AdmissionResponse{Result: &metav1.Status{Message: "k8s-strip: " + err.Error()}}
	}
	response.UID = review.Request.UID
	w.Header().Set("Content-Type", "application/json")
	answer := &admissionv1.AdmissionReview{TypeMeta: review.TypeMeta, Response: response}
	if err := json.NewEncoder(w).Encode(answer); err != nil {
		slog.Error("cannot send the admission response", "error", err)
	}
}

func (h *Handler) review(request *admissionv1.AdmissionRequest) (*admissionv1.AdmissionResponse, error) {
	if request.Kind.Kind != "Pod" || request.Operation != admissionv1.Create {
		return nil, fmt.Errorf("unexpected request: %s %s", request.Operation, request.Kind.Kind)
	}
	if len(request.Object.Raw) == 0 {
		return nil, errors.New("request has no pod")
	}
	pod := &corev1.Pod{}
	if err := json.Unmarshal(request.Object.Raw, pod); err != nil {
		return nil, fmt.Errorf("cannot read the pod: %w", err)
	}
	h.observe(pod.Name)
	// The API's copy of a static pod. The kubelet runs the pod from its own file,
	// so stripping the copy would only hide what the pod really uses.
	if _, mirrored := pod.Annotations[corev1.MirrorPodAnnotationKey]; mirrored {
		return &admissionv1.AdmissionResponse{Allowed: true}, nil
	}

	result := Strip(pod)
	for _, note := range result.Notes {
		slog.Warn("pod not fully stripped", "namespace", request.Namespace, "pod", pod.GenerateName+pod.Name, "reason", note)
	}
	response := &admissionv1.AdmissionResponse{Allowed: true}
	if len(result.Patch) == 0 {
		return response, nil
	}
	patch, err := json.Marshal(result.Patch)
	if err != nil {
		return nil, fmt.Errorf("cannot build the patch: %w", err)
	}
	patchType := admissionv1.PatchTypeJSONPatch
	response.Patch = patch
	response.PatchType = &patchType
	return response, nil
}
