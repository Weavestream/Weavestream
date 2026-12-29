---
label: UniFi
icon: plug
description: Connect Ubiquiti UniFi controllers to sync network gateways, switches, access points, and clients.
---

# UniFi Integration

**UniFi** is Ubiquiti's networking ecosystem for gateways, switches, access points, network controllers, and connected client devices.

The Weavestream UniFi driver imports network hardware inventory and connected client records through the UniFi Site Manager API into tenant asset records.

## Overview & Features

- **Site-to-Company Mapping**: Map each UniFi site to a Weavestream company, so a console that serves several customers can be split between them.
- **Devices by Kind**: Map switches, access points, gateways and other devices to different asset layouts, or keep one **Devices** resource for all of them.
- **Infrastructure & Client Ingestion**: Syncs UniFi hardware nodes (gateways, switches, APs) as well as discovered client devices.
- **Real-Time Network Telemetry**: Keeps IP address, MAC address, firmware version, and online/offline status updated.
- **Separate Device and Client Resources**: Project managed infrastructure and connected clients into independently configured asset layouts. Clients are off by default and can be filtered per organization mapping.
- **UniFi Section on the Asset Page**: A read-only section shows device state, firmware, ports, radios and health.

## Synced Data Reference

The UniFi driver extracts the following network hardware and client fields:

| Field | Description | Data Type |
|---|---|---|
| **Device Name** | UniFi device or client display name | Text / String |
| **Model** | Hardware model identifier (e.g. `USG-PRO-4`, `USW-Pro-24-PoE`, `U6-Pro`) | Text |
| **Site** | Name of the source UniFi site | Text |
| **IP Address** | Current management IP address | IP Address |
| **MAC Address** | Hardware MAC address | Text |
| **Firmware** | Installed UniFi OS or device firmware version | Text |
| **Last Seen** | Last controller check-in timestamp | Date / Timestamp |
| **Status** | Current operational status (`Online`, `Offline`, `Adopting`) | Single Select / Text |

## Setup Instructions

The **Credentials & schedule** tab shows the same steps as a setup guide. Press **Check setup** there to verify steps 1 and 2. Check setup does not check the site mappings in step 3.

### Prerequisites

- A UI account that is **Owner** or **Super Admin** of the UniFi consoles to inventory.
- A UniFi Site Manager **API key** created with that account.

### Step 1: Create a Site Manager API key in UniFi

1. Sign in to UniFi Site Manager at [unifi.ui.com](https://unifi.ui.com) with the UI account that is Owner or Super Admin of your consoles.
2. Open **Settings → API Keys**.
3. Press **Create New API Key**.
4. Copy the key. UniFi shows it only once. If you lose it, create a new key.

About the key:

- The key belongs to the UI account that created it, and sees what that account sees.
- Site Manager lists devices only for consoles where that account is Owner or Super Admin.
- Site Manager API keys are read-only. Weavestream only reads from UniFi.
- The Site Manager API v1 allows 10,000 requests per minute. Above that, it returns HTTP 429 with a `Retry-After` header, and Weavestream waits and tries again.

See Ubiquiti's [Site Manager API: Getting Started](https://developer.ui.com/site-manager/v1.0.0/gettingstarted) and [List Devices](https://developer.ui.com/site-manager/v1.0.0/listdevices) pages.

### Step 2: Paste the key into Weavestream

1. In Weavestream, open **Admin → Integrations → New Integration**.
2. Select **UniFi Site Manager**.
3. Enter the **API Key**. Leave **API Base URL** at its default, `https://api.ui.com`.
4. Select **Create**. New integrations start paused.
5. On **Credentials & schedule**, press **Test connection**, then **Check setup**.

If you change the **API Base URL** to a different host, enter the API key again in the same save. Weavestream refuses to send a saved key to a new host.

### Step 3: Map each UniFi site to a company

Open **Organizations**. Each UniFi site that the key can see is listed, named after its console and the site. Map each site to its Weavestream company, so a console that serves several customers can be split between them.

Devices and clients are read for the mapped site only. Clients are read through the console itself, through Ubiquiti's [cloud connector](https://developer.ui.com/network/v10.6.106/connectorget):

- The console must be online when the sync runs.
- UniFi can refuse client reads when the key's account is not the owner of the console.
- A site that cannot be matched to its console fails the run instead of syncing nothing.

**Moving from a whole-console mapping:** a console and its sites cannot be mapped together. Existing whole-console mappings keep working. To split a console, remove the whole-console mapping first, then map the sites. Devices are created again under the new site mapping, so archive the assets of the old mapping once the first site sync has finished.

### Step 4: Map device and client fields

1. Open **Devices fields**. Pick the asset layout, the match key (`mac` is suggested), and the field mappings.
2. Open **Clients fields** and do the same for connected clients. The match key `name` is suggested, because UniFi's client list does not include the MAC address.

**Devices or device kinds.** **Devices** maps every UniFi device. Four kind resources map one kind each: **Switches**, **Access points**, **Gateways**, and **Other devices** (devices the kind rules do not recognise). Each can use its own asset layout. Map Devices or the kind resources, never both: both together would write each device twice, so Weavestream refuses to turn both on. A new integration starts with Switches, Access points and Gateways on, and Devices, Other devices and Clients off.

**Moving from Devices to the kind resources.** Turn Devices off, then turn the kind resources on and sync. A kind resource takes over the assets Devices already created when the MAC address matches and the asset layout is the same, instead of creating copies. If you point a kind resource at a different layout, it creates new assets. A MAC address that matches more than one asset is skipped and reported on the sync run, not guessed.

**Clients are optional.** To read clients, tick the enable box on **Clients fields**. On each organization mapping you can then keep only wired or only wireless clients, skip guest-network clients, or keep only clients with a name. Ticking a connection type keeps only that type, so VPN and other client types are dropped. A client that a filter drops is archived after two full syncs at least 12 hours apart, unless a mass-removal hold stops it.

**The UniFi section.** Each device asset shows a read-only **UniFi** section: model, kind, state, firmware, MAC, IP, and the console and site names. Devices read through a site also show health, ports and radios. UniFi limits requests to 100 a minute per console and each device takes two requests, so a large site makes the sync slow (up to about 20 minutes a run at 600 devices). Above 600 devices per site, the rest show **Details not loaded this run**.

### Step 5: Dry run, then sync

1. On **Credentials & schedule**, set **Status** to active and select **Save changes**.
2. Press **Dry run** and review the result in **Run history**.
3. Press **Run sync now** for the initial import.

### Check setup results

Check setup reads one page of the Site Manager device list (`GET /v1/devices`). It does not read clients.

| Result | Step to revisit |
|---|---|
| No API key is saved, or the API Base URL is not a valid URL | Step 2 |
| UniFi does not accept the API key (HTTP 401) | Steps 1 and 2 |
| The key's account has no permission (HTTP 403), or the key sees no consoles | Step 1 |
| The API Base URL does not resolve, points to a private address, or is not the Site Manager API (HTTP 404 or a non-JSON answer) | Step 2 |
| UniFi is rate limiting, returns a server error, or cannot be reached | Try again later |

Check setup never shows UniFi's own error text.

The shipped driver uses the cloud-hosted UniFi Site Manager APIs; it does not connect directly to a local controller with a controller username and password.
