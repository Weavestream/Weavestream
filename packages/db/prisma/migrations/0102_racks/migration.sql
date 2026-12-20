CREATE TABLE "racks" (
    "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "name" TEXT NOT NULL,
    "site" TEXT,
    "room" TEXT,
    "description" TEXT,
    "height" INTEGER NOT NULL CHECK ("height" > 0),
    "u1_at_top" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 1 CHECK ("revision" > 0),
    "archived_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL
);

CREATE UNIQUE INDEX "racks_company_id_id_key" ON "racks" ("company_id", "id");
CREATE INDEX "racks_company_id_archived_at_idx" ON "racks" ("company_id", "archived_at");

CREATE TABLE "rack_placements" (
    "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL,
    "rack_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "asset_id" UUID REFERENCES "assets"("id") ON DELETE NO ACTION ON UPDATE CASCADE,
    "label" TEXT,
    "color" TEXT,
    "notes" TEXT,
    "bottom" INTEGER,
    "height" INTEGER,
    "face" TEXT,
    "full_depth" BOOLEAN NOT NULL DEFAULT false,
    "positions" INTEGER,
    "parent_id" UUID,
    "position" INTEGER,
    "rail" TEXT,
    "rail_order" INTEGER,
    "needs_review" BOOLEAN NOT NULL DEFAULT false,
    "archived_at" TIMESTAMP(3),
    FOREIGN KEY ("company_id", "rack_id") REFERENCES "racks"("company_id", "id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "rack_placements_kind_check" CHECK ((
        ("kind" = 'equipment' AND ("asset_id" IS NOT NULL OR btrim("label") <> '') AND "positions" IS NULL)
        OR ("kind" = 'reservation' AND "asset_id" IS NULL AND "positions" IS NULL)
        OR ("kind" = 'shelf' AND "asset_id" IS NULL AND "positions" >= 2
            AND "parent_id" IS NULL AND "rail" IS NULL)
    ) IS TRUE),
    CONSTRAINT "rack_placements_location_check" CHECK ((
        ("bottom" >= 0 AND "height" > 0 AND "face" IN ('front', 'rear')
            AND "parent_id" IS NULL AND "position" IS NULL AND "rail" IS NULL AND "rail_order" IS NULL)
        OR ("parent_id" IS NOT NULL AND "parent_id" <> "id" AND "position" > 0
            AND "bottom" IS NULL AND "height" IS NULL AND "face" IS NULL AND NOT "full_depth"
            AND "rail" IS NULL AND "rail_order" IS NULL)
        OR ("rail" IN ('left', 'right') AND "rail_order" > 0
            AND "bottom" IS NULL AND "height" IS NULL AND "face" IS NULL AND NOT "full_depth"
            AND "parent_id" IS NULL AND "position" IS NULL)
    ) IS TRUE)
);

CREATE UNIQUE INDEX "rack_placements_company_id_rack_id_id_key"
    ON "rack_placements" ("company_id", "rack_id", "id");
CREATE UNIQUE INDEX "rack_placements_parent_id_position_key"
    ON "rack_placements" ("parent_id", "position");
CREATE UNIQUE INDEX "rack_placements_active_asset_key"
    ON "rack_placements" ("asset_id") WHERE "asset_id" IS NOT NULL AND "archived_at" IS NULL;
CREATE INDEX "rack_placements_company_id_asset_id_idx" ON "rack_placements" ("company_id", "asset_id");

ALTER TABLE "rack_placements"
    ADD CONSTRAINT "rack_placements_company_id_rack_id_parent_id_fkey"
    FOREIGN KEY ("company_id", "rack_id", "parent_id")
    REFERENCES "rack_placements"("company_id", "rack_id", "id")
    ON DELETE NO ACTION ON UPDATE CASCADE;
