package admission

import (
	"fmt"
	"regexp"
	"strings"

	corev1 "k8s.io/api/core/v1"
)

// xmsFlag matches -Xms with its value. Group 1 is what precedes the flag (so
// that "foo-Xms1g" is not a match), group 2 is the flag itself. The value may
// contain shell or Kubernetes variables: -Xms${HEAP}m, -Xms$(HEAP), -Xms"$HEAP".
var xmsFlag = regexp.MustCompile(
	"(^|:-|[\\s\"'=(,;`])" +
		`(-Xms(?:\$\(\([^)]*\)\)|\$\([^)]*\)|\$\{[^}]*\}|\$\w+|"\$[^"\s]*"|[\w.]+)+)`)

// removeXms cuts every -Xms flag out of the text, with the quotes and the space
// that belonged to it, and leaves everything else as it was.
func removeXms(text string) string {
	for {
		match := xmsFlag.FindStringSubmatchIndex(text)
		if match == nil {
			return text
		}
		start, end := widen(text, match[4], match[5])
		text = text[:start] + text[end:]
	}
}

// widen extends the range of a flag to its own quotes and one side's spaces.
func widen(text string, start, end int) (int, int) {
	if isQuotedWord(text, start, end) {
		start--
		end++
	}
	// In "OPTS=-Xms1g java" the space ends the assignment, so it has to stay.
	if start > 0 && text[start-1] == '=' {
		return start, end
	}
	if end < len(text) && isBlank(text[end]) {
		for end < len(text) && isBlank(text[end]) {
			end++
		}
		return start, end
	}
	for start > 0 && isBlank(text[start-1]) {
		start--
	}
	return start, end
}

// isQuotedWord is true for a flag that is a whole quoted shell word. Leaving
// its quotes behind would pass an empty argument to the program.
func isQuotedWord(text string, start, end int) bool {
	if start == 0 || end == len(text) {
		return false
	}
	quote := text[start-1]
	if (quote != '"' && quote != '\'') || text[end] != quote {
		return false
	}
	return start == 1 || isBlank(text[start-2]) || text[start-2] == '\n' || text[start-2] == '='
}

func isBlank(c byte) bool {
	return c == ' ' || c == '\t'
}

// stripXms removes -Xms from the command, arguments and literal env values.
func (r *Result) stripXms(path string, container *corev1.Container) {
	r.stripWords(path+"/command", container, container.Command, true)
	r.stripWords(path+"/args", container, container.Args, len(container.Command) == 0)
	for i := range container.Env {
		value := container.Env[i].Value
		if stripped := removeXms(value); stripped != value {
			r.replace(fmt.Sprintf("%s/env/%d/value", path, i), stripped)
		}
	}
}

// stripWords handles one of command and args. When fallsBack is set, an empty
// list would make Kubernetes run the image's own command or arguments instead.
func (r *Result) stripWords(path string, container *corev1.Container, words []string, fallsBack bool) {
	kept := []string{}
	changed := false
	for _, word := range words {
		stripped := removeXms(word)
		if stripped != word {
			changed = true
			if strings.TrimSpace(stripped) == "" {
				continue
			}
		}
		kept = append(kept, stripped)
	}
	switch {
	case !changed:
	case len(kept) > 0:
		r.replace(path, kept)
	case fallsBack:
		r.Notes = append(r.Notes, fmt.Sprintf(
			"container %s: -Xms kept, it is the only argument and removing it would run the image's defaults", container.Name))
	default:
		r.remove(path)
	}
}
