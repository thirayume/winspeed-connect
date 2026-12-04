---
name: worldfert-enterprise-context
description: Read the canonical WorldFert operating context from docs before changing this project.
---
# WorldFert context loader

Business documentation lives only in docs/. This file is an agent entrypoint, not a second context pack.

1. Read [Windows Shared-Context](../../../docs/sale-app/qa/SHARED-CONTEXT.md), [master documentation portal](../../../docs/README.md), and [AI agents governance](../../../docs/06-ai-agents-and-governance/README.md).
2. Read recent updates in [agent collaboration log](../../../docs/sale-app/handover/AGENT-COLLABORATION.md) and [go-live status](../../../docs/deploy/r740/GO-LIVE-STATUS.md).
3. For business/product rules read [executive & product hub](../../../docs/01-executive-and-product/README.md), [approval policies](../../../docs/sale-app/handover/APPROVAL-POLICIES.md), and [WinSpeed master data rules](../../../docs/sale-app/handover/WINSPEED-MASTER-DATA-RULES.md).
4. For engineering, DB & WinSpeed internals read [architecture & engineering hub](../../../docs/03-architecture-and-engineering/README.md) and [database & WinSpeed native hub](../../../docs/04-database-and-winspeed-native/README.md).
5. For deployment & operations read [R740 deployment guide](../../../docs/deploy/r740/README.md) and [operations & IT hub](../../../docs/05-operations-and-deployment/README.md).

Current code and migration definitions determine software behavior. Distinguish enforced controls, human procedures, historical observations and inferences. Never promote an archived statement into a verified current fact. Update the canonical docs in the same change when behavior changes. Preserve existing user edits and do not expose credentials or operational personal data in reusable documentation.
