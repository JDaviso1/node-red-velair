# Security policy

## Reporting a problem
Please **don't open a public issue** for a security problem in this module. Report it privately instead: on GitHub, go to the repository's **Security** tab and choose **Report a vulnerability**. I'll reply as soon as I can, and credit you in the fix if you'd like.

## What this covers
This module: its Node-RED nodes, the example flow, and how they handle input and talk to the AC.

## What it doesn't cover
- **The air conditioner's own Wi-Fi module and its local API**, which have no password by design (see [Security and privacy](README.md#security-and-privacy) in the README). Problems there are for the manufacturer, UFLEX, to fix.
- **The manufacturer's cloud service.** This module never contacts it.
- **Node-RED itself**, which has its own security policy.

## Supported versions
Only the latest release gets fixes.
