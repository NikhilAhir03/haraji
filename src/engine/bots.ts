// The demonstration bidders. They are always shown as bots, never as people.

/** What bot number `bot` thinks a lot is worth: 105% to 150% of the start price, fixed for the whole sale. */
export function botValue(lotId: number, bot: number, startPrice: number, increment: number): number {
  const mixed = Math.imul(lotId * 31 + bot * 17 + 7, 2654435761) >>> 0;
  return Math.round((startPrice * (1.05 + (mixed % 46) / 100)) / increment) * increment;
}

/** Called about once a second for each bot and lot. Returns the limit the bot offers now, or null. */
export function botBid(lot: { minimum: number; increment: number; endsAt: number }, value: number, now: number, random: () => number = Math.random): number | null {
  if (lot.minimum > value) return null; // too dear for this bot
  const left = lot.endsAt - now;
  // Like people, bots wake up when the end is near.
  const eager = left < 12_000 ? 0.3 : left < 45_000 ? 0.06 : 0.02;
  if (random() > eager) return null;
  return Math.min(value, lot.minimum + Math.floor(random() * 4) * lot.increment);
}

export const CATALOG = [
  { title: 'Mahindra 575 DI tractor, 2016', detail: '45 HP, 3,900 hours, new rear tyres.', startPrice: 250_000, increment: 5000 },
  { title: 'Rotavator, 6 feet', detail: '42 blades, gearbox serviced this year.', startPrice: 40_000, increment: 1000 },
  { title: 'Groundnut thresher', detail: 'Tractor driven, used for four seasons.', startPrice: 60_000, increment: 1000 },
  { title: 'Diesel pump set, 5 HP', detail: 'With 30 feet of delivery pipe.', startPrice: 8000, increment: 250 },
  { title: 'Seed drill, 9 rows', detail: 'For groundnut, cotton and wheat.', startPrice: 20_000, increment: 500 },
  { title: 'Trolley, two wheels, 3 tonnes', detail: 'Hydraulic tipping, tyres at half life.', startPrice: 70_000, increment: 2000 },
  { title: 'Drip irrigation set for 2 acres', detail: 'Main line, laterals and filter. One season old.', startPrice: 15_000, increment: 500 },
  { title: 'Power sprayer, 16 litres', detail: 'Battery and hand operated.', startPrice: 2500, increment: 100 },
];
