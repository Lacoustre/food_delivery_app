import { NextRequest, NextResponse } from 'next/server'
import { getUberQuote, UberQuoteError } from '@/lib/uberDirect'

/**
 * Delivery fee for display at checkout, straight from Uber.
 *
 * Display only — create-payment-intent re-quotes before charging, so a
 * tampered response here cannot change what the customer actually pays.
 */
export async function POST(request: NextRequest) {
  try {
    const { deliveryAddress, scheduledFor, subtotal } = await request.json()

    if (typeof deliveryAddress !== 'string' || !deliveryAddress.trim()) {
      return NextResponse.json({ error: 'Delivery address is required' }, { status: 400 })
    }

    const quote = await getUberQuote({
      dropoffAddress: deliveryAddress.trim(),
      pickupReadyDt: typeof scheduledFor === 'string' ? scheduledFor : undefined,
      manifestTotalValue: typeof subtotal === 'number' ? Math.round(subtotal * 100) : undefined
    })

    return NextResponse.json({
      fee: quote.fee,
      currency: quote.currency,
      durationMinutes: quote.durationMinutes,
      quoteId: quote.quoteId
    })
  } catch (error) {
    console.error('quote-delivery failed:', error)
    // Uber answers address_undeliverable for both an address it cannot resolve
    // and one that resolved fine and is out of range — but it says which, and
    // how far. Pass that on: "check the street number and ZIP" is wrong, and
    // maddening, when the address was right all along.
    if (error instanceof UberQuoteError) {
      return NextResponse.json(
        {
          error: error.customerMessage,
          // So checkout can offer the one thing that still works.
          outOfRange: error.outOfRange
        },
        { status: 422 }
      )
    }
    return NextResponse.json(
      { error: 'We could not check delivery for that address. Please try again in a moment.' },
      { status: 422 }
    )
  }
}
