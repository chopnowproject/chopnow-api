/**
 * Seed ~25 ACTIVE + isOpen vendors spread across the three catalogue distance
 * tiers around the Douala fallback point, so the consumer feed's infinite
 * scroll (keyset pagination) is actually exercisable in the browser.
 *
 * Distribution (relative to DOUALA_FALLBACK 4.0511, 9.7679):
 *   - 5 vendors  < 2km  → plan 1 ("Près de toi")
 *   - 6 vendors  2–5km  → plan 2 ("Un peu plus loin")
 *   - 14 vendors 5–10km → plan 3 ("Tout Douala")
 *
 * 25 total > the 20/page size, so page 1 returns the 20 closest with a
 * nextCursor, and expanding "Tout Douala" + scrolling pulls the final 5.
 *
 * Each vendor gets 2 menu items (some with searchable dish names like "Ndolé",
 * "Eru", "Poulet DG") so the server-side `q` filter has something to match.
 *
 * Usage:
 *   npx ts-node prisma/seed-catalogue-demo.ts
 *
 * Re-running is safe — phone-based upsert + userId-scoped vendor check, same
 * idempotency contract as seed-smoke.ts.
 */
import { PrismaClient, UserRole, VendorType, VendorStatus } from '@prisma/client';

// Consumer browser falls back to this when geolocation is denied/out-of-zone
// (DOUALA_FALLBACK in the PWA). Seeding around it means the demo works even
// without granting location.
const BASE = { lat: 4.0511, lng: 9.7679 };

// Degrees-per-km conversions at Douala's latitude (~4°N). Latitude is ~111km
// per degree everywhere; longitude shrinks by cos(lat).
const KM_PER_DEG_LAT = 111;
const KM_PER_DEG_LNG = 111 * Math.cos((BASE.lat * Math.PI) / 180);

const QUARTIERS = ['Makepe', 'Bonamoussadi', 'Akwa', 'Bonapriso', 'Deido', 'Bepanda', 'Logpom'];
const TYPES: VendorType[] = [VendorType.INFORMAL, VendorType.SEMI_FORMAL, VendorType.RESTAURANT];
const DISHES = [
  ['Ndolé + viande', 'Poulet DG'],
  ['Eru + water fufu', 'Poisson braisé'],
  ['Poulet DG', 'Plantains frits'],
  ['Koki + manioc', 'Jus de gingembre'],
  ['Sauce arachide', 'Bobolo'],
  ['Poisson braisé', 'Miondo'],
];

interface SeedVendor {
  name: string;
  km: number;
  angleDeg: number;
}

// 25 vendors with ascending target distances so the tiers fill predictably.
const PLAN_1: SeedVendor[] = [
  { name: 'Chez Maman Nkolo', km: 0.4, angleDeg: 20 },
  { name: 'Le Bon Goût', km: 0.8, angleDeg: 110 },
  { name: 'Tantine Grillades', km: 1.1, angleDeg: 200 },
  { name: 'Snack du Carrefour', km: 1.5, angleDeg: 290 },
  { name: 'Mama Africa Food', km: 1.8, angleDeg: 45 },
];
const PLAN_2: SeedVendor[] = [
  { name: 'Resto La Terrasse', km: 2.4, angleDeg: 70 },
  { name: 'Chez Tonton Eru', km: 2.9, angleDeg: 150 },
  { name: 'Grill House Makepe', km: 3.3, angleDeg: 230 },
  { name: 'Le Palais du Ndolé', km: 3.8, angleDeg: 310 },
  { name: 'Saveurs du Pays', km: 4.3, angleDeg: 15 },
  { name: 'Cantine Express', km: 4.8, angleDeg: 95 },
];
const PLAN_3: SeedVendor[] = Array.from({ length: 14 }, (_, i) => ({
  name: `Resto Tout Douala ${i + 1}`,
  km: 5.3 + i * 0.32, // 5.3 → 9.46 km, all inside the 10km radius
  angleDeg: (i * 47) % 360,
}));

const ALL: SeedVendor[] = [...PLAN_1, ...PLAN_2, ...PLAN_3];

function offsetCoords(km: number, angleDeg: number): { lat: number; lng: number } {
  const rad = (angleDeg * Math.PI) / 180;
  const dLat = (km * Math.cos(rad)) / KM_PER_DEG_LAT;
  const dLng = (km * Math.sin(rad)) / KM_PER_DEG_LNG;
  return { lat: BASE.lat + dLat, lng: BASE.lng + dLng };
}

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    let created = 0;
    let updated = 0;

    for (let i = 0; i < ALL.length; i++) {
      const v = ALL[i];
      const { lat, lng } = offsetCoords(v.km, v.angleDeg);
      // Unique, stable phone per demo vendor (9-digit Cameroon form, +237).
      const phone = `+2376${String(80000000 + i)}`; // +237680000000 .. +237680000024
      const type = TYPES[i % TYPES.length];
      const quartier = QUARTIERS[i % QUARTIERS.length];

      const vendorUser = await prisma.user.upsert({
        where: { phone },
        update: { isActive: true, role: UserRole.VENDOR },
        create: { phone, role: UserRole.VENDOR, displayName: v.name },
      });

      const existing = await prisma.vendor.findUnique({ where: { userId: vendorUser.id } });
      let vendorId: string;
      if (!existing) {
        const inserted = await prisma.$queryRaw<Array<{ id: string }>>`
          INSERT INTO vendors (
            id, "userId", name, description, type, status,
            quartier, "pointOfReference", location,
            "whatsappPhone", "momoPhone", "isOpen", "declaredCapacity",
            "createdAt", "updatedAt"
          ) VALUES (
            gen_random_uuid(), ${vendorUser.id}, ${v.name},
            ${`Démo catalogue — ${quartier}, ~${v.km.toFixed(1)} km.`},
            ${type}::"VendorType", ${VendorStatus.ACTIVE}::"VendorStatus",
            ${quartier}, 'Repère de démo',
            ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography,
            ${phone.slice(4)}, ${phone.slice(4)}, TRUE, 30,
            NOW(), NOW()
          )
          RETURNING id
        `;
        vendorId = inserted[0].id;
        created++;
      } else {
        vendorId = existing.id;
        await prisma.$executeRaw`
          UPDATE vendors
          SET "isOpen" = TRUE,
              status = ${VendorStatus.ACTIVE}::"VendorStatus",
              location = ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography
          WHERE id = ${vendorId}
        `;
        updated++;
      }

      // Two searchable menu items per vendor — idempotent by (vendorId, name).
      const dishes = DISHES[i % DISHES.length];
      for (let d = 0; d < dishes.length; d++) {
        const name = dishes[d];
        const already = await prisma.item.findFirst({
          where: { vendorId, name },
          select: { id: true },
        });
        if (!already) {
          await prisma.item.create({
            data: {
              vendorId,
              name,
              description: `${name} — spécialité de ${v.name}.`,
              priceXAF: 1500 + d * 500,
              isAvailable: true,
              isInStock: true,
            },
          });
        }
      }
    }

    console.log(`\n✅ Catalogue demo seed complete — ${created} created, ${updated} updated.`);
    console.log(`   ${ALL.length} vendors around (${BASE.lat}, ${BASE.lng}):`);
    console.log(
      `     plan 1 (<2km): ${PLAN_1.length}   plan 2 (2–5km): ${PLAN_2.length}   plan 3 (5–10km): ${PLAN_3.length}`,
    );
    console.log('   Page size is 20 → the first page returns a nextCursor; expand');
    console.log('   "Tout Douala" and scroll to load the final page.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
