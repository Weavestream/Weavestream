---
label: Integration drivers
icon: plug
order: 190
description: The standard every new integration driver follows, and what the conformance test checks.
---

# Integration Drivers

New pull drivers follow one pattern, shared today by Level RMM, Google Workspace and Microsoft 365. Following it is what lets several integrations share one asset: Map layouts pre-selects the same layout and fields for each of them, the integration priority order decides which one owns each field, and the Differences tab shows where a person changed a value.

`apps/api/src/integrations/drivers/driver-conformance.spec.ts` checks every registered driver against this page. A driver that declares `matchSuggestions` must pass all of it.

## Resources

Describe each asset resource as a `StandardResourceSpec` in one `RESOURCES` record, and build everything from it with the helpers in `drivers/standard-resources.ts`:

| Driver member | Helper |
| --- | --- |
| `descriptor.resources` | `standardResources(RESOURCES)` |
| `recommendedDestinations` | `standardRecommendedDestinations(driverKey, RESOURCES)` |
| `listSourceFields()` | `standardSourceFields(spec, { matchAlwaysPresent, extras })` |

- **Match key.** Use a `MATCH_KEYS` entry (serial number, email, group email) when the record has one. Override only `field` when the source names it differently (`{ ...MATCH_KEYS.email, field: 'primaryEmail' }`).
- **Layout hints.** Use `LAYOUT_HINTS` for computers, phones, people and distribution lists. Hint order decides the pre-selected layout, so drivers that see the same kind of record must use the same list.
- **Standard facts.** Take every fact from `STANDARD_FIELDS`. If a fact is missing, add it to the catalog, not to the driver. Override only the label when the source is narrower than the fact (`MAC address (Wi-Fi)`).

- **Identity guard.** `identityGuardField` names a source field that identifies the record for certain (a person's `entra_object_id`). It only detects conflicts: when the two sides hold different values, the run reports an `identity_conflict` and nothing is written. Precedence does not change. Pages of such a resource take one lock per match value and per asset, shared by all integrations, in the order described in `assets/identity-lock.ts`.
- **Fill blanks only.** `unverifiedFillsBlanksOnly` is for a source whose records often cannot prove who they are (HaloPSA users). Unless both sides hold the same identity value, its records only fill empty fields and update their own values. Decided on every write, so no state is stored. The field mapping screen says so while the operator has not mapped the identity field; a run is not affected.
- **Owned facts.** `preferredFields` lists the standard facts this driver should win over the operator's priority order, between verified records only (HaloPSA: a person's phone). Use it only where the source is the place people keep that fact current.
- **Resources that overlap.** `mutuallyExclusiveWith` lists resource keys that deliver the same upstream records as this one (UniFi: `devices` and its per-kind resources). It is read in both directions, so naming the other side once is enough. Turning a resource on while an exclusive sibling is on is refused with 409; turning one off is always allowed. Map layouts warns an integration that already has both on.
- **Taking over from another resource.** `adoptsFromResourceKeys` names resources this one replaces. While such a resource is off, a record of this resource takes over the asset that the other resource bound for the same organization mapping, instead of creating a second asset, and the sync binding moves with it. It needs the same asset layout and a single match key; MAC addresses are compared normalised. Two or more candidates are reported on the run and nothing is adopted, and nothing is adopted when a mapping holds more than 2000 candidates. Declare both fields together when a resource is split: exclusion prevents double writes, adoption prevents duplicates.

## Company matching and profile

- Set `capabilities.matchSuggestions` to offer **Suggest matches** (name matching over `listSourceOrgs()`, bulk accept, create companies). Off by default.
- A page may carry `notes`: counts of records left out on purpose. They are shown on the run and change nothing else.
- `listSourceOrgs()` may return `aliases` (other names of the organization). They are used for match suggestions only, and always need review.
- `listSourceOrgDomains()` is optional: it adds the email-domain tier of match suggestions. Bound it, and return null past the bound.
- `fetchCompanyProfile()` with `capabilities.companyProfile` enables the opt-in profile fill on a mapping. Return facts only; the framework validates them, keeps hand-edited values and writes the audit record.

## Records

- `fields` holds the name, the match key and the standard facts. Nothing else is written into the operator's layout fields.
- Everything else goes into `section`: plain data validated against `integrationSectionSchema`, never HTML. The runner drops an invalid or credential-shaped section with a run warning.
- Leave the match key empty when the source has none (for example, a VM without a serial). The asset is then created and bound by its source id.

## Setup and errors

- `normalizeConfig()` (optional) returns the config as it is stored. `secretDestination()` (optional) replaces the origin comparison of `secretBoundConfigKeys` when a bound value is not a plain URL. Most drivers need neither.
- Ship a `setupGuide` and a `diagnose()` that checks it. Failure messages name a guide step and never carry provider error text.
- Throw `DriverResourceUnavailableError` from the first page of `fetchRecords` when the tenant cannot provide a resource at all (not licensed, an optional permission not granted). The runner skips it with a warning and keeps its bindings.
- Optional data that fails becomes a note in the section (`optional()` in `drivers/run-cache.ts`). Only a `DriverRateLimitError` may escape.

## HTTP and isolation

- Call `fetchWithRetry` (or `oauthFetch`). It never follows a redirect unless the caller passes `redirect: 'follow'`, because a redirect would carry the API key or token to another host. Do not pass `'follow'` on an authenticated request.
- Never echo provider error text. Errors carry the HTTP status and a fixed message.
- Before you fetch, check that `ctx.externalOrgId` belongs to the connected account or tenant. Knowing an id is not access.
- Cache lookups that every page of a run needs with `runCached()` from `drivers/run-cache.ts`, and call `evictRun()` on the last page.

## Drivers outside the standard

Breeze (typed reconstruction) and the earlier Action1, NinjaOne and UniFi drivers predate this pattern. They write their own fields and do not take part in shared assets. Do not copy them for a new driver.

A driver outside the standard can still return a `section` on its records; the runner stores it the same way. NinjaOne (`ninjaone/ninjaone.sections.ts`), Action1 (`action1/action1.sections.ts`) and UniFi (`unifi/unifi.sections.ts`) do this: operators keep their field mappings, and the section shows the live state around them.

## Request pacing

A provider that rate-limits per account gets a `pace` on every `fetchWithRetry` call (`{ key, minIntervalMs }`, one key per upstream account). Calls that share a key are spaced at least that far apart, retries included, and a 429 holds every caller of the key for its `Retry-After`. NinjaOne and Action1 use it.

## Source fields that stop arriving

For records with `fields`, the runner keeps the keys that a complete traversal received on its checkpoint (`sourceFields`). **Field mappings** then marks a mapped source field that the last complete sync did not receive. A resumed traversal leaves the stored keys unchanged, and an empty list means unknown, so nothing is marked. A missing key never clears a layout field.
