{{/*
Labels selecting the notes-mcp pod.
*/}}
{{- define "notes-mcp.selectorLabels" -}}
app.kubernetes.io/name: notes-mcp
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/*
Standard labels applied to every notes-mcp resource.
*/}}
{{- define "notes-mcp.labels" -}}
{{ include "notes-mcp.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | quote }}
{{- end -}}

{{/*
Hardened container securityContext shared by the server and the init
container: read-only root filesystem, no privilege escalation, every
capability dropped and seccomp RuntimeDefault.
*/}}
{{- define "notes-mcp.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop:
    - ALL
seccompProfile:
  type: RuntimeDefault
{{- end -}}
