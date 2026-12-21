---
label: Racks
icon: server
order: 885
description: Map front and rear rack units, document shared shelves, find available space and print a rack elevation.
---

# Racks

Open a company in the desktop app and select **Racks** to see its cabinets. Search by name or filter by site and archive state. **Largest full-depth gap** shows the largest continuous opening clear on both faces.

## Create a rack

Select **New rack**, enter a name and choose a height from 1 to 100 whole rack units (U). Add a site and room to distinguish cabinets with the same name. U1 starts at the bottom by default. Choose **U1 at top** to match a cabinet numbered from the top down. Changing direction relabels the units without moving equipment.

Select a free unit on the front or rear and choose an action.

| Action | When to use it |
|---|---|
| **Link existing asset** | Search across the company’s [asset layouts](/features/assets/). The rack follows the asset’s name unless you set a label override. |
| **Add equipment** | Label a patch panel, blanking plate or other equipment without creating an asset. You can link it later. |
| **Reserve space** | Hold a position for a future installation. |
| **Add shelf** | Place several devices or reservations side by side in the same units. |

Check **Full depth** when a device occupies both faces. Otherwise the opposite face can hold separate equipment. For a vertical power strip, choose **Add 0U item** under **Side rails**. Rail items use no numbered units.

## Share a shelf

Suppose a firewall sits at the front of U10 and two small appliances share a shelf behind it.

1. Place the firewall at front U10 with **Full depth** unchecked.
2. Choose rear U10 and **Add shelf** with two positions. Leave **Full depth** unchecked here too.
3. Open **View shelf**. Add the first appliance in position 1 and reserve position 2.
4. When the second appliance arrives, open its reservation and choose **Install in reserved position**. The firewall and the first appliance stay in place.

Use **Add to shelf** for a free position or **Add position** to expand the shelf up to 32 positions. Removing one item leaves a gap and preserves the other position numbers. Numbering runs left to right from the mounting face. A full-depth shelf appears mirrored on the opposite face.

If a single device is already mounted, select **Convert to shared shelf** to keep it in position 1. Moving a shelf moves all its contents. Empty the shelf before removing it.

## Find space and move equipment

Choose **Find space**, enter the height and select **Front**, **Rear** or **Full depth**. A 2U server needs two consecutive free units on both faces. A rear power strip at U8 rules out U8–9 even if the front looks empty. Shelf vacancies are listed separately.

Weavestream checks documented occupancy. Verify physical clearance, weight and power at the site.

Select a device to open its asset. On the asset page, **Physical location** takes you back to the placement. An asset can occupy only one active position. Use **Edit / Move** to change its location within the same company or **Replace device** to keep the position and change the asset. Removing a placement leaves the asset intact.

## Rack photos

Select **Photos** next to **Find space** to see the rack’s photos. The number on the button shows how many photos are attached. Choose **Add photos**, select one or more images, add an optional caption to each and choose **Upload photo** or **Upload photos**. HEIC and HEIF photos are not supported. Save them as JPEG or PNG first. Check for visible passwords or access codes before uploading.

The same images appear under **Photos → Racks** in the company. Select a thumbnail in either view to open the original in a new tab. Deleting a photo from the rack removes it from both views. Photos are read-only in the portal and on archived racks.

## Print a site copy

Open **Print / PDF** and choose **Print / Save as PDF** to use the browser’s print dialog. The dated elevation includes both faces, a numbered key for shelf contents and any 0U items. It omits rack photos, private notes and credentials. Check the preview before sharing because equipment labels and site details are visible.

## Archive, restore and purge

- **Archive a rack** to preserve its layout and release its active asset assignments. If an asset has since moved elsewhere, review the conflicts before restoring. You can convert the conflicting links to labels and leave the current assignments intact.
- **Archive an asset** to flag its position for review. It still occupies space until you remove or replace it. Restoring the asset clears the archive warning.
- **Permanently delete an asset** and its position remains as unlinked equipment for review, including in archived racks. An existing custom label stays. Otherwise a safe asset name can survive deletion as the rack label. Weavestream uses a neutral label for sensitive, redacted or oversized names. Remove the placement first if you also want to free the space.

## Access

Racks are available to signed-in operators and super admins with the appropriate company access. Read-only access allows viewing and printing. Editing and archiving require write access.

Contractors and operators who work in the portal see a read-only **Racks** page there. They can open an elevation, find space, follow **Physical location** from an asset and print. Editing stays in the desktop admin area, and contractors can never change racks.

Rack data is unavailable to client users, API keys and MCP connections. Changes are recorded in the [audit log](/features/audit/).
