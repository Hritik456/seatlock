# P5 (Part B): Deploy to AWS with a public demo
Mode: plan first. Implement only after I approve.
**Start only when my AWS account is active and PageCite is live.**

## Goal
Put SeatLock on a public HTTPS URL, deployed by GitHub Actions, with a demo that strangers can use safely.

## Read these files
- `CLAUDE.md`
- `docker-compose.yml`, the Caddyfile and `docs/results.md`
- PageCite's deploy as a reference (read only): `C:\Users\hriti\dev\pagecite\deploy`, its `docker-compose.prod.yml` and its `.github/workflows`

## Constraints
- **Reuse PageCite's deploy pattern:** images on GHCR, deploy through SSM with OIDC, no port 22, no long-lived AWS keys in GitHub.
- **Instance:** measure the memory of the production stack first. Then recommend sharing PageCite's instance or using a separate one, with the monthly cost of each. I decide before anything is created.
- **Domain:** a free DuckDNS subdomain, with HTTPS from Caddy.
- **Safe public demo:**
  - Razorpay **test keys** only. The page says clearly that no real money is charged.
  - Never send email to an address that a visitor typed, because anyone could use that to spam people. Show the confirmation on the page instead.
  - The naive route and fake providers are off.
  - A scheduled job resets the demo event, so it never stays sold out. It must not touch a booking that is being paid.
  - A strict CSP that allows only what Razorpay Checkout needs.
- **Never run the 1,000 requests/s test against the shared instance.** Run a small smoke load only, and keep its numbers separate from the local ones.

## Deliverables
- `docker-compose.prod.yml`, `deploy.yml`, the bootstrap and deploy scripts, a runbook with rollback steps
- A checklist of the AWS, Razorpay and DNS steps that I do by hand, in order

## Done when
- The public URL works on a phone: guest → hold → test payment → CONFIRMED through a real Razorpay test webhook.
- The stack comes back by itself after an instance reboot, and `check-invariants` reports 0 violations.
- A push to main deploys only after CI is green, and a rollback has been tried once.

## Out of scope
Kubernetes, multi-region, autoscaling, Phase B features.

## Finish
README: add the live URL and an architecture note. Add a P5 (Part B) log row.
