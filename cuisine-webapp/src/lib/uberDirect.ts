// Uber Direct (Deliveries API) client — Node/Next.js twin of
// supabase/functions/_shared/uberDirect.ts (that one runs on Deno, so the
// code can't be shared directly; keep the two in sync when editing).
//
// Requires env vars (in .env.local and the hosting provider's config):
//   UBER_DIRECT_CLIENT_ID
//   UBER_DIRECT_CLIENT_SECRET
//   UBER_DIRECT_CUSTOMER_ID

const UBER_AUTH_URL = 'https://auth.uber.com/oauth/v2/token'
const UBER_API_BASE = 'https://api.uber.com/v1/customers'

// Single-location restaurant; used as the pickup point for every delivery.
export const RESTAURANT_PICKUP = {
  name: 'Taste of African Cuisine',
  address: '200 Hartford Turnpike, Vernon, CT 06066',
  phone: '+18608055121',
  lat: 41.82457,
  lng: -72.4978,
}

/**
 * A quote Uber refused, with the reason kept intact.
 *
 * Uber answers address_undeliverable both for an address it cannot resolve and
 * for one that resolved perfectly well and is simply too far away — but it
 * says which in metadata.details, including the actual distance. That was
 * being thrown away, so checkout told a customer 24 miles out to "check the
 * address includes a street number, town and ZIP". She checked it, found it
 * correct, and reported that card payment was broken: the card form only
 * appears once delivery is quotable, so from her side the payment step simply
 * never arrived.
 */
export class UberQuoteError extends Error {
  readonly code: string | null
  /** Miles from the restaurant to the dropoff, when Uber worked it out. */
  readonly distanceMiles: number | null
  /** The radius Uber is enforcing on this account. */
  readonly maxRadiusMiles: number | null

  constructor(raw: string, code: string | null, distanceMiles: number | null, maxRadiusMiles: number | null) {
    super(raw)
    this.name = 'UberQuoteError'
    this.code = code
    this.distanceMiles = distanceMiles
    this.maxRadiusMiles = maxRadiusMiles
  }

  /** The address is fine; it is out of range. Uber only gives a distance then. */
  get outOfRange(): boolean {
    return this.distanceMiles !== null
  }

  /** What a customer should be told, which is the truth in both cases. */
  get customerMessage(): string {
    if (this.outOfRange) {
      const miles = Math.round(this.distanceMiles!)
      const radius = Math.round(this.maxRadiusMiles ?? 10)
      return `That address is about ${miles} miles away and we can only deliver within ${radius} miles of Vernon, so no courier will take it. You can still order it for pickup.`
    }
    return 'We could not find that address. Check it includes a street number, town and ZIP.'
  }
}

// "…(Max Radius: 10.00 miles, Calculated Distance: 24.07 miles)." — the only
// place Uber says how far away it decided the address was.
function parseQuoteFailure(status: number, body: string): UberQuoteError {
  let code: string | null = null
  let details = ''
  try {
    const parsed = JSON.parse(body)
    code = typeof parsed?.code === 'string' ? parsed.code : null
    details = typeof parsed?.metadata?.details === 'string' ? parsed.metadata.details : ''
  } catch {
    // Not JSON. Fall back to the raw body, which still carries the numbers.
    details = body
  }
  const distance = details.match(/Calculated Distance:\s*([\d.]+)\s*miles/i)
  const radius = details.match(/Max Radius:\s*([\d.]+)\s*miles/i)
  return new UberQuoteError(
    `Uber quote failed: ${status} ${body}`,
    code,
    distance ? Number(distance[1]) : null,
    radius ? Number(radius[1]) : null
  )
}

export interface UberQuote {
  quoteId: string
  fee: number // dollars
  currency: string
  durationMinutes: number | null
  expires: string | null
}

export interface UberDispatchResult {
  deliveryId: string
  trackingUrl: string | null
  status: string
  fee: number | null // dollars
}

async function getAccessToken(): Promise<string> {
  const clientId = process.env.UBER_DIRECT_CLIENT_ID
  const clientSecret = process.env.UBER_DIRECT_CLIENT_SECRET
  if (!clientId || !clientSecret) {
    throw new Error('Uber Direct credentials not configured')
  }

  const res = await fetch(UBER_AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
      scope: 'eats.deliveries',
    }),
  })
  if (!res.ok) {
    throw new Error(`Uber auth failed: ${res.status} ${await res.text()}`)
  }
  const data = await res.json()
  if (!data.access_token) throw new Error('Uber auth response missing access_token')
  return data.access_token
}

export async function createUberDelivery(order: {
  orderNumber: string
  dropoffAddress: string
  dropoffName: string
  dropoffPhone: string | null
  items: { name: string; quantity: number }[]
}): Promise<UberDispatchResult> {
  const customerId = process.env.UBER_DIRECT_CUSTOMER_ID
  if (!customerId) throw new Error('Uber Direct customer id not configured')

  const token = await getAccessToken()

  const res = await fetch(`${UBER_API_BASE}/${customerId}/deliveries`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      external_id: order.orderNumber,
      pickup_name: RESTAURANT_PICKUP.name,
      pickup_address: RESTAURANT_PICKUP.address,
      pickup_phone_number: RESTAURANT_PICKUP.phone,
      pickup_latitude: RESTAURANT_PICKUP.lat,
      pickup_longitude: RESTAURANT_PICKUP.lng,
      dropoff_name: order.dropoffName,
      dropoff_address: order.dropoffAddress,
      dropoff_phone_number: order.dropoffPhone || RESTAURANT_PICKUP.phone,
      manifest_items: order.items.map(i => ({
        name: i.name,
        quantity: i.quantity,
      })),
    }),
  })
  if (!res.ok) {
    throw new Error(`Uber delivery create failed: ${res.status} ${await res.text()}`)
  }
  const data = await res.json()
  return {
    deliveryId: data.id,
    trackingUrl: data.tracking_url || null,
    status: data.status || 'pending',
    // Uber returns fee in cents
    fee: typeof data.fee === 'number' ? data.fee / 100 : null,
  }
}

/**
 * The authoritative delivery fee: we charge exactly what Uber quotes, so
 * there is no distance tier table any more.
 *
 * `pickupReadyDt` is an ISO-8601 pickup time for scheduled orders (Uber
 * accepts these up to 30 days out). Quotes expire after 15 minutes, so this
 * is re-quoted server-side at payment time regardless of what was displayed.
 */
export async function getUberQuote(params: {
  dropoffAddress: string
  dropoffPhone?: string | null
  pickupReadyDt?: string
  manifestTotalValue?: number // cents
}): Promise<UberQuote> {
  const customerId = process.env.UBER_DIRECT_CUSTOMER_ID
  if (!customerId) throw new Error('Uber Direct customer id not configured')

  const token = await getAccessToken()

  const body: Record<string, unknown> = {
    pickup_address: RESTAURANT_PICKUP.address,
    pickup_latitude: RESTAURANT_PICKUP.lat,
    pickup_longitude: RESTAURANT_PICKUP.lng,
    pickup_phone_number: RESTAURANT_PICKUP.phone,
    dropoff_address: params.dropoffAddress,
    dropoff_phone_number: params.dropoffPhone || RESTAURANT_PICKUP.phone,
  }
  if (params.pickupReadyDt) body.pickup_ready_dt = params.pickupReadyDt
  if (typeof params.manifestTotalValue === 'number') {
    body.manifest_total_value = Math.round(params.manifestTotalValue)
  }

  const res = await fetch(`${UBER_API_BASE}/${customerId}/delivery_quotes`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    throw parseQuoteFailure(res.status, await res.text())
  }

  const data = await res.json()
  if (typeof data.fee !== 'number') {
    throw new Error('Uber quote response missing fee')
  }
  return {
    quoteId: data.id,
    fee: data.fee / 100, // Uber returns cents
    currency: data.currency || 'usd',
    durationMinutes: typeof data.duration === 'number' ? data.duration : null,
    expires: data.expires || null,
  }
}
