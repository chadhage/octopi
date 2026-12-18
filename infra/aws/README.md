# AWS: CloudFormation YAML + PowerShell

See [shared contract and commands](../README.md). Prerequisites: PowerShell 7.2+,
AWS CLI v2, Docker/npm, an authenticated operator with CloudFormation/IAM/KMS
deployment permissions, and:

- ACM certificate for the API domain in the deployment region.
- ACM certificate for the static web domain in **us-east-1** (CloudFront).
- A public Route 53 hosted zone covering both domains. Existing validated
  certificates/domains are inputs, not invented placeholder resources.

```powershell
.\infra\aws\Deploy.ps1 -Region us-east-1 -Name octopi `
  -CertificateArn $ApiCertificateArn -ApiDomain $ApiDomain `
  -WebCertificateArn $WebCertificateArn -WebDomain $WebDomain `
  -HostedZoneId $HostedZoneId @auth
```

`foundation.yaml` creates private Multi-AZ RDS PostgreSQL, generated per-owner
password secrets, a customer-managed rotating KMS key, ECR, ECS, private DNS
discovery, HTTPS-only ALB, Route 53 aliases, private S3 and CloudFront OAC.
It also configures native logs, RDS enhanced monitoring and backup retention.
The regionally supported PostgreSQL 16 minor is resolved by the script; supply
`-DatabaseEngineVersion` to pin an approved minor.

`service.yaml` is reused for three one-shot operation task definitions and five
long-running services. The script runs bootstrap and both owning migrations,
checks task exit codes, and only then creates/updates services. No API task gets
administrator credentials. Services have no public IPs, ECS Exec is disabled,
and execution-role image/log/secret access is resource scoped. Model credentials
can be selected with `-OpenaiSecretArn`, `-AnthropicSecretArn`, `-McpSecretArn`;
use AWS-managed Secrets Manager encryption or this foundation's KMS key.

The regional RDS CA bundle is downloaded from AWS's official trust store and
placed in Secrets Manager before any task starts. It is not a CloudFormation
parameter (regional/global bundles can exceed CloudFormation's 4-KiB parameter limit).

The public API uses its provided certificate with TLS 1.2/1.3. Static content
uses the provided CloudFront certificate and TLS 1.2 minimum. Origin bucket
access is restricted to that distribution; no website-public S3 bucket is used.
The worker has desired count one; leases handle overlap during rolling replacement.
One NAT gateway is an intentional cost/reliability tradeoff.

CloudFormation/RDS deletion protection and retained snapshots/buckets/secrets/KMS
keys deliberately prevent accidental data destruction. See the shared guide for
WAF/log-sink exceptions and feature-only S3/CloudFront publication.
No CloudFormation deployment or live AWS validation was executed during generation.
