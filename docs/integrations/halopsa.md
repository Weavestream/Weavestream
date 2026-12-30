---
label: HaloPSA
icon: plug
description: Sync the sites and users of each HaloPSA client into your layouts, match Halo clients to companies in bulk, and open Weavestream from a Halo screen.
---

# HaloPSA Integration

The Weavestream HaloPSA driver is **read-only**: apart from asking for its access token, it only sends `GET` requests and never changes anything in Halo. One Halo client is one Weavestream company.

## Overview & Features

- **Match suggestions**: Weavestream proposes the company for each Halo client; you accept the safe ones in one press and review the rest.
- **One person, one asset**: Halo users go into the **People** layout and match on email, the same as Microsoft 365 and Google Workspace.
- **Company details (optional)**: fill a company's phone, address and website from its Halo client.
- **Open in Weavestream**: a link on a Halo screen opens the right company or person.

## Synced Data Reference

| Resource | Suggested layout | Matched on | Layout fields filled (when mapped) | HaloPSA section on the asset page |
|---|---|---|---|---|
| **Sites** | Sites | Halo site ID | Name, Halo site ID, Phone, Time zone | Client, main contact, invoice site, Halo site ID, Open in Halo |
| **Users** | People | Email | Name, Email, Phone, Entra object ID | Status, client, site, important contact, service account, other email addresses, last updated in Halo, Halo user ID, Open in Halo |
| **User sites** (off by default) | - | - | - | Links each person to their site |

Inactive clients, sites and users are not synced. One that becomes inactive goes stale like any record that is no longer seen. If Halo ever lists a record of another client, it is dropped with a run warning and nothing goes stale on that run; a record that names no client fails the resource. When Halo's count of records disagrees with what it lists, everything listed is synced and nothing goes stale. The run says how many inactive users were skipped.

## Setup

1. In Halo, open **Configuration > Integrations > HaloPSA API**, then **View Applications** and **New**. Set **Authentication Method** to **Client ID and Secret (Services)** and choose a dedicated API agent. Copy the **Client ID** and **Client Secret**.
2. On the application's **Permissions** tab allow **read:customers** only. The API agent needs a role that can view customers, sites and users.
3. In Weavestream, add a HaloPSA integration. Enter the **Base URL** (https; a bare host such as `example.halopsa.com` is saved as https, `http` is refused), the **Tenant** if your Halo uses one, the **Client ID** and the **Client Secret**.
4. Press **Test connection**, then **Check setup**.
5. Open **Organizations** and map your clients (below).
6. Open **Map layouts**. Map Users to **People** on **Email**, Sites to **Sites** on **Halo site ID**, and map **Entra object ID** in both Halo and Microsoft 365.
7. Press **Dry run**, then **Run sync now**. Enable **User sites** once Sites and Users have synced.

Changing the base URL or the tenant asks for the credentials again, so a saved secret is never sent to another host.

## Match clients to companies

The **Organizations** tab lists every Halo client in one place, split into **Unmatched** and **Matched**. Each unmatched client shows its best suggested company. Suggestions and mapping a client take full access to every company, because an unmapped client may be anyone's:

| Match | What is compared | Accepted by **Accept all exact** |
|---|---|---|
| Name | The client name and company name, ignoring case, accents, punctuation, a leading "The" and endings such as Ltd, Limited or PLC | Yes, when it is one client and one company |
| Top-level name | The client's top-level name, only when no other client shares it | No, review it |
| Email domain | The email domains of the client's users against the company's website and monitored domains. Shared mailbox providers are ignored | No, review it |
| Similar name | Only when nothing above matched: the company whose name is closest, shown with its match as a percentage | No, review it |

For a Halo with more than 5,000 users the email domains are not compared. Halo is read at most once a minute for this list. Suggestions load when the tab opens, and **Refresh** reads them again.

When several companies fit one client, or several clients fit one company, the row is marked **Review**. When two or more companies have a similarly close name, the row says **Multiple close matches** and no company is picked for you. There is no match on a recorded Halo id, because Weavestream stores none on a company.

Filter the unmatched list by **Suggested matches** or **No suggested matches**, and search by client name or id. To map clients:

- **Match to a company...** in a row's menu maps that one client to the company you choose.
- Select rows and press **Accept suggested** to map each selected client to its suggested company. Rows that need review are left out and counted.
- **Accept all exact** maps every client with an exact one-to-one name match.
- Select clients with no suggestion and press **Create companies** to create and map them. Weavestream asks you to confirm and to verify your identity, and it needs permission to manage companies. No company is ever created without that. Companies are created 25 at a time. If something fails part-way, the ones already created stay, and each of the others is listed with the reason and stays selected.

## People shared with Microsoft 365

- A Halo user whose email equals that of one person in the **same company** joins that person. Matching ignores case.
- **Verified** means both sides hold the same Entra object ID. Only then may Halo replace values Microsoft 365 wrote, by the priority order, and only then does Halo go first for phone.
- **Unverified** (one side has no Entra object ID, or the field is not mapped): still one person, but the Halo user only fills empty fields and updates its own values. It never replaces a value someone typed or another integration wrote, and never adds its Entra object ID to a person it joined; the differences are listed instead. The Users field mapping screen says so while the Entra object ID is not mapped; runs are not affected.
- **Same email, different Entra object ID**: an **identity conflict**, shown at the top of the run. Nothing is merged and nothing is written, also for a person who was already linked.
- All of this is decided again every time the record syncs, so a person becomes verified when a matching id appears.
- **Same Entra object ID, different email**: the Halo user becomes its own asset and the run shows the other one as a suggestion. Nothing is merged.
- **No email**: the user is matched only by Halo user ID, within the company.
- Microsoft 365 always follows the [integration priority order](/integrations/#several-integrations-on-one-asset). It is above HaloPSA by default, so it wins name and job title, also for a person Halo created first.
- **Phone**: on a verified person HaloPSA goes first, whatever the priority order says, because the service desk is where people keep the number current. On an unverified person it only fills an empty phone. A phone someone typed is still theirs when the mapping preserves manual edits.

Verification needs the **Entra object ID** field mapped for Halo **and** Microsoft 365.

## Fill company details

Open a mapping and turn on **Fill company details from HaloPSA**. On each sync, Weavestream reads the client's main site and website:

- an empty phone, address, website or country is filled once;
- a value Weavestream filled earlier follows Halo;
- a value someone edited, or that was there before (even one equal to Halo's), is kept, and a filled value someone cleared stays empty;
- an empty value in Halo never clears anything.

Turning it on needs permission to manage companies. Only what Halo provides is filled, so a website may stay empty, and a country Halo sends only as its own number is left out. Every change is in the audit log. Dry runs change nothing.

## Open Weavestream from Halo

Add a custom button or link in Halo that opens one of:

```
https://<your Weavestream address>/admin/go/halo/client/<Halo client id>
https://<your Weavestream address>/admin/go/halo/user/<Halo user id>
```

Use the id variable your Halo version offers. Someone who is signed out signs in and comes back to the link. The page opens only if that person may read the company (and the asset); otherwise it says "Not found", the same as for an id that does not exist, for a disabled mapping or integration, or when two Halo instances use the same id and the person may see both.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Authentication failed | Client ID, Client Secret, Base URL and Tenant |
| A resource is skipped as forbidden | The API agent's role must be able to read customers, sites and users |
| "Same email, different object id" conflict | Two people share one address, or the person was re-created in Entra ID. Correct the source, or the stored Entra object ID |
| "The limit of 500 reads per sync was reached" | This Halo does not list email addresses, so each user is read on its own. The other users are left as they were |
| A client has no suggestion | Map it with **Add mapping** |
