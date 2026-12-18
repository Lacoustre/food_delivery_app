import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { verifyAuth } from '@/lib/verifyAuth'
import Stripe from 'stripe'
import { supabase } from '@/lib/supabase'
import { computeOrderTotals } from '@/lib/pricing'
import { promotionsService } from '@/lib/promotionsService'
import { getUberQuote, UberQuoteError } from '@/lib/uberDirect'
import { getOpenState } from '@/lib/hours'
import { priceCart, type CartItemInput } from '@/lib/cartPricing'

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2025-12-15.clover'
})

export async function POST(request: NextRequest) {
  try {
    // Authenticated now. The route records who the order is for so the Stripe
    // webhook can create it if the browser never calls create-order — and an
    // open endpoint let anyone mint payment intents and live Uber quotes.
    const caller = await verifyAuth(request)
    if (!caller) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const {
      items,
      orderType,
      deliveryAddress,
      scheduledFor,
      promoCode,
      currency = 'usd',
      customerInfo,
      // The intent this checkout already prepared, if any, so a changed total
      // reprices it rather than abandoning it and making another.
      existingIntentId
    }: {
      items: CartItemInput[]
      orderType: 'delivery' | 'pickup'
      deliveryAddress?: string
      scheduledFor?: string
      promoCode?: string
      currency?: string
      customerInfo?: { name?: string; email?: string; phone?: string }
      existingIntentId?: string
    } = await request.json()

    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: 'Cart is empty' }, { status: 400 })
    }

    // Refuse before taking money. Scheduled orders are exempt.
    if (!scheduledFor) {
      const state = await getOpenState()
      if (!state.open) {
        return NextResponse.json(
          { error: state.reason || 'The restaurant is closed.' },
          { status: 409 }
        )
      }
    }
    if (orderType !== 'delivery' && orderType !== 'pickup') {
      return NextResponse.json({ error: 'Invalid order type' }, { status: 400 })
    }

    // Never trust a client-supplied price. The dish and every add-on are
    // priced from the database, and that is what gets charged, whatever the
    // page displayed. create-order prices the same way, so they can't differ.
    const priced = await priceCart(supabase, items)
    if (!priced.ok) {
      return NextResponse.json({ error: priced.error }, { status: 400 })
    }
    const subtotal = priced.subtotal

    // Never trust a client-supplied discount either — validate the promo
    // code server-side and derive the real discount from it.
    let promoDiscount = 0
    if (promoCode) {
      const promoResult = await promotionsService.validatePromoCode(promoCode, subtotal)
      if (!promoResult.valid) {
        return NextResponse.json({ error: promoResult.error || 'Invalid promo code' }, { status: 400 })
      }
      promoDiscount = promoResult.discount || 0
    }

    // Delivery is priced by Uber. Re-quote here rather than trusting whatever
    // the checkout page displayed — and never fall back to an estimate, since
    // a guessed fee is charged as if it were real.
    let deliveryFee = 0
    // Kept for pending_orders: the webhook reuses this quote rather than
    // re-quoting, which would return a different fee minutes later.
    let uberQuoteId: string | null = null
    if (orderType === 'delivery') {
      if (!deliveryAddress) {
        return NextResponse.json({ error: 'Delivery address is required' }, { status: 400 })
      }
      try {
        const quote = await getUberQuote({
          dropoffAddress: deliveryAddress,
          pickupReadyDt: scheduledFor,
          manifestTotalValue: Math.round(subtotal * 100)
        })
        deliveryFee = quote.fee
        uberQuoteId = quote.quoteId ?? null
      } catch (quoteError) {
        console.error('Uber quote failed:', quoteError)
        return NextResponse.json(
          {
            error: quoteError instanceof UberQuoteError
              ? quoteError.customerMessage
              : 'We could not arrange delivery to that address. Please try again in a moment.',
            outOfRange: quoteError instanceof UberQuoteError && quoteError.outOfRange
          },
          { status: 422 }
        )
      }
    }

    const { total } = computeOrderTotals({
      subtotal,
      orderType,
      deliveryFee,
      promoDiscount
    })

    // Reuse the intent this checkout already has, if it has one.
    //
    // The client prepares a payment whenever the total, address or order type
    // changes — a delivery quote arriving is enough. Creating a fresh intent
    // each time left nine abandoned shells in Stripe for a single order, and a
    // pending_orders row behind each of them. Stripe lets an unconfirmed
    // intent be repriced, which is all that is actually needed.
    let paymentIntent: Stripe.PaymentIntent | null = null

    if (existingIntentId) {
      try {
        const existing = await stripe.paymentIntents.retrieve(existingIntentId)
        const reusable =
          existing.status === 'requires_payment_method' ||
          existing.status === 'requires_confirmation'

        // Only this customer's own intent, so a guessed id cannot be repriced.
        if (reusable && existing.metadata?.supabase_user_id === caller.uid) {
          paymentIntent = await stripe.paymentIntents.update(existing.id, {
            amount: Math.round(total * 100),
            metadata: { supabase_user_id: caller.uid }
          })
        }
      } catch {
        // Gone, or never ours. Fall through and make a new one.
      }
    }

    if (!paymentIntent) {
      paymentIntent = await stripe.paymentIntents.create({
        amount: Math.round(total * 100),
        currency,
        // Cards only, named explicitly.
        //
        // automatic_payment_methods with allow_redirects: 'never' was meant to
        // do this, and does filter the top-level list — but it leaves Link
        // enabled, and Link carries its own menu inside the payment form. On
        // 2026-12-18 the live checkout offered Card, Bank and "Klarna, powered
        // by Link". Choosing Bank and pressing Pay answered "No account
        // connected" and went no further: that customer could not pay at all,
        // with no explanation and nothing reaching the kitchen.
        //
        // The same trap as Cash App in November. Anything that leaves this
        // page needs a return_url, and a customer sent away and returned lands
        // on a fresh page that never calls /api/create-order — so the order
        // would exist only if the Stripe webhook rescued it, with no
        // confirmation screen and no receipt. The restaurant takes card only;
        // offer only what finishes here.
        //
        // Apple Pay and Google Pay still appear where the device supports
        // them: they are wallets carried on the card type, not methods of
        // their own.
        payment_method_types: ['card'],
        metadata: { supabase_user_id: caller.uid }
      })
    }

    // Record what this order would be, keyed by the intent. If the browser
    // dies between confirming the card and calling create-order, the Stripe
    // webhook builds the order from this instead of the customer being
    // charged for nothing. Everything stored here is already server-validated
    // — prices looked up, promo checked, Uber quoted — so the webhook trusts
    // it without re-deriving anything from the client.
    try {
      const admin = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
        { auth: { persistSession: false } }
      )
      // pending_orders.user_id references profiles(id). A customer who
      // confirmed their email by clicking the link was signed in without ever
      // going through the login form, which is where the browser used to
      // create that row — so they arrived here with none, the insert below
      // failed with 23503, and their payment was refused however many times
      // they tried. Migration 68 creates the row on signup; this makes sure a
      // missing one can never again cost an order.
      const { error: profileError } = await admin.from('profiles').upsert(
        {
          id: caller.uid,
          name: caller.name || caller.email?.split('@')[0] || 'Customer',
          email: caller.email,
          role: 'customer'
        },
        { onConflict: 'id', ignoreDuplicates: true }
      )
      if (profileError) {
        // Not fatal on its own: the row may well exist already and simply be
        // unwritable (profiles.email is unique). Let the insert below decide.
        console.error('Could not ensure the profile row before payment:', profileError)
      }

      // Keep the phone number the customer just typed. Signup never asks for
      // one, and nothing wrote it back, so profiles.phone was null for every
      // customer — and checkout, which prefills from the profile and refuses
      // to take payment without a phone, made each of them type it again on
      // every order. Only fills a blank one, so a number edited in the
      // account page is not overwritten by a one-off at checkout.
      const typedPhone = customerInfo?.phone?.trim()
      if (typedPhone) {
        const { error: phoneError } = await admin
          .from('profiles')
          .update({ phone: typedPhone })
          .eq('id', caller.uid)
          .is('phone', null)
        if (phoneError) {
          console.error('Could not save the customer phone number:', phoneError)
        }
      }

      const { error: writeError } = await admin.from('pending_orders').upsert({
        payment_intent_id: paymentIntent.id,
        user_id: caller.uid,
        payload: {
          items: priced.lines.map(l => ({
            id: l.id,
            quantity: l.quantity,
            modifierIds: l.modifiers.map(m => m.id),
            notes: l.notes
          })),
          // As priced here — dish, add-ons and note — so the webhook records
          // exactly what was charged for without pricing anything again.
          lines: priced.lines,
          orderType,
          deliveryAddress: orderType === 'delivery' ? deliveryAddress : null,
          scheduledFor: scheduledFor ?? null,
          promoCode: promoCode ?? null,
          customerInfo: customerInfo ?? null,
          subtotal,
          deliveryFee,
          promoDiscount,
          total,
          uberQuoteId: uberQuoteId ?? null
        }
      }, { onConflict: 'payment_intent_id' })
      // supabase-js returns its errors rather than throwing them, so the
      // try/catch around this never saw a failed write.
      if (writeError) throw writeError
    } catch (pendingError) {
      // The backstop has to exist before the customer can pay. Without it, a
      // payment that succeeds while the browser dies is money taken with no
      // order and nothing to rebuild one from. That happened on 2026-09-22:
      // the customer got no confirmation and paid a second time.
      //
      // So refuse the payment instead. An error at checkout is recoverable;
      // a silent charge is not.
      console.error('pending_orders write failed — refusing to take payment:', pendingError)
      try {
        await stripe.paymentIntents.cancel(paymentIntent.id)
      } catch (cancelError) {
        console.error('Could not cancel the unusable payment intent:', cancelError)
      }
      return NextResponse.json(
        { error: 'We could not start this payment. Please try again in a moment.' },
        { status: 503 }
      )
    }

    // Return the quoted fee so checkout can reconcile its display with what
    // is actually being charged.
    return NextResponse.json({
      clientSecret: paymentIntent.client_secret,
      // So the next call for this checkout reprices this intent rather than
      // abandoning it and creating another.
      paymentIntentId: paymentIntent.id,
      total,
      deliveryFee
    })
  } catch (error) {
    console.error('Error creating payment intent:', error)
    return NextResponse.json({ error: 'Payment failed' }, { status: 500 })
  }
}
