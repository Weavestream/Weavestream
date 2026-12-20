---
label: IP Address Management (IPAM)
icon: table
order: 890
description: Tenant-scoped IPv4 subnet tracking with occupancy detection, reservations, conflicts, and address-space visualization.
---

# IP Address Management (IPAM)

Weavestream includes built-in, tenant-scoped IPv4 IPAM so teams can track subnet usage without leaving their documentation system.

![IPAM](./assets/ipam.png)

## What IPAM does

- Manage per-company subnets with name, CIDR, optional VLAN, gateway, and notes
- Auto-discover occupied addresses from asset fields of type `IP_ADDRESS`
- Support manual reservations for infrastructure that is not represented as a full asset record
- Detect and highlight conflicts when multiple assets share the same IP
- Show utilization (`used / free / total usable`) for each subnet

## Subnet Management

Admin users with write access to the company can:

- Create, edit, archive, and restore subnets
- Search/filter subnet lists and optionally include archived subnets
- Navigate to subnet detail pages with utilization, conflicts, and occupancy context

Each subnet enforces normalized IPv4 CIDR input and uniqueness within the same company.

## Occupants and Reservations

The subnet detail view combines two data sources:

1. **Occupants (auto-discovered):** assets with an IPv4 address in the subnet on a field with **Include in IPAM** enabled
2. **Reservations (manual):** named IP holds for devices or services not modeled as assets yet

**Include in IPAM** is on by default for new and existing IP address fields. If many devices use the same gateway, open their asset layout, select the **Gateway** field, uncheck **Include in IPAM**, and save the layout. Leave it checked on the router's own IP address field.

This excludes the field from occupancy, utilization, and conflicts for all assets using the layout, including in the client portal. The field still validates and stores IP addresses. Checking the box again includes existing values without editing any assets.

Reservation writes are validated in real time and server-side:

- IP must be valid IPv4
- IP must be inside the target subnet
- IP must be unique within the subnet's reservation set

## Address Space View

Each subnet includes an address-space view that marks addresses as:

- Free
- Asset-occupied
- Reserved
- Conflict
- Network/broadcast (for prefixes `/30` and larger)

For very large ranges, IPAM automatically switches to a compact assigned-address list instead of rendering a full grid.

## Client Portal Visibility

IPAM is also available in the client portal as a read-only experience:

- Subnet list with utilization and conflict indicators
- Per-subnet detail view of occupants, reservations, and address space

In the portal, reservations show the address and label but not the staff notes, and no subnet, reservation or provenance response carries staff user ids or integration details (where a record came from). Staff see all of it.

Occupants that come from an IP address field hidden from clients, or from an archived field, are left out of the portal. Utilization, claimed and free counts, and conflicts in the portal are worked out from what the client can see, so they can differ from the staff view of the same subnet.

## Permissions and Scope

- Read operations require `asset.read` within the company
- Write operations require `asset.write` within the company
- Data is tenant-scoped by company

## Auditability

Subnet and reservation mutations are written to the audit log, including create/update/archive/restore for subnets and create/update/delete for reservations.
