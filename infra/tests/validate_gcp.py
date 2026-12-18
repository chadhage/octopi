"""Validate rendered YAML against Google's actual Cloud Run v1 discovery schema."""
import copy
import json
from pathlib import Path
import urllib.request

import jsonschema
import yaml

root = Path(__file__).resolve().parents[1]
cache = root / ".generated" / "cloud-run-v1-discovery.json"
if not cache.exists():
    with urllib.request.urlopen("https://run.googleapis.com/$discovery/rest?version=v1", timeout=30) as response:
        cache.write_bytes(response.read())
discovery = json.loads(cache.read_text())
schemas = copy.deepcopy(discovery["schemas"])
for schema in schemas.values():
    schema.pop("id", None)  # Discovery names are not JSON Schema base URIs.


def normalize(value):
    if isinstance(value, dict):
        if "$ref" in value:
            value["$ref"] = "#/definitions/" + value["$ref"]
        if value.get("type") == "any":
            del value["type"]
        # Discovery's read-only/deprecated fields are documentation, not JSON Schema validation.
        if value.get("type") == "object" and "properties" in value and "additionalProperties" not in value:
            value["additionalProperties"] = False
        for child in value.values():
            normalize(child)
    elif isinstance(value, list):
        for child in value:
            normalize(child)


normalize(schemas)
files = sorted((root / ".generated" / "gcp-validation").glob("*.yaml"))
assert len(files) == 8, "Render all service and operation variants first"
for path in files:
    manifest = yaml.safe_load(path.read_text())
    kind = manifest["kind"]
    schema = {"$ref": f"#/definitions/{kind}", "definitions": schemas}
    jsonschema.Draft4Validator(schema).validate(manifest)
    if kind == "Service":
        template = manifest["spec"]["template"]
        containers = template["spec"]["containers"]
        assert template["spec"]["timeoutSeconds"] == 600
        assert template["metadata"]["annotations"]["run.googleapis.com/vpc-access-egress"] == "all-traffic"
        assert containers[0]["ports"] == [{"containerPort": 3000}]
        assert not any(env["name"] == "PORT" for env in containers[0]["env"]), "Cloud Run reserves PORT; containerPort injects it"
        expected = "all" if "gateway" in path.name else "internal"
        assert manifest["metadata"]["annotations"]["run.googleapis.com/ingress"] == expected
        if "worker" in path.name:
            annotations = template["metadata"]["annotations"]
            assert annotations["autoscaling.knative.dev/minScale"] == "1"
            assert annotations["autoscaling.knative.dev/maxScale"] == "1"
            assert annotations["run.googleapis.com/cpu-throttling"] == "false"
    else:
        spec = manifest["spec"]["template"]["spec"]["template"]["spec"]
        containers = spec["containers"]
        environment = {env["name"]: env for env in containers[0]["env"]}
        assert environment["SHUTDOWN_CLOUD_SQL_PROXY"]["value"] == "true"
        assert "--quitquitquit" in containers[1]["args"], "Otherwise the job sidecar never exits"
        assert spec["maxRetries"] == 0
    for container in containers:
        for environment in container.get("env", []):
            if "PASSWORD" in environment["name"] or "API_KEY" in environment["name"] or environment["name"] == "MCP_SERVERS_JSON":
                assert "valueFrom" in environment, "Credential must be a cloud secret reference"
    if len(containers) == 2:
        assert containers[1]["name"] == "cloud-sql-proxy"
        assert "--private-ip" in containers[1]["args"]
print("GCP: eight rendered manifests pass official Cloud Run v1 schema and runtime wiring assertions.")
