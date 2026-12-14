ALTER TABLE "pos_sale_lines" ADD COLUMN "serial_numbers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sale_lines" ADD COLUMN "returned_serial_numbers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sale_lines" ADD COLUMN "lot_allocations" jsonb DEFAULT '[]'::jsonb NOT NULL;