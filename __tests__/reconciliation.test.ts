import { ERPStore } from '../src/erpStore';
import { ReconciliationEngine } from '../src/reconciliationEngine';
import { CashApplicationSaga } from '../src/sagaWorkflow';
import { Invoice, PaymentSettlement } from '../src/types';

describe('Freely B2B Reconciliation & Cash Application Engine', () => {
  let erpStore: ERPStore;
  let engine: ReconciliationEngine;
  let saga: CashApplicationSaga;

  const mockInvoices: Invoice[] = [
    {
      id: 'inv_001',
      invoiceNumber: 'INV-2026-001',
      customerId: 'cust_dallas_bistro_44',
      customerName: 'Dallas Prime Bistro',
      totalAmountCents: 200000, // $2,000.00
      balanceCents: 200000,
      status: 'OPEN',
      lineItems: [
        {
          id: 'li_1',
          sku: 'USDA-RIBEYE-10OZ',
          description: 'USDA Prime Ribeye 10oz (Case of 24)',
          quantity: 2,
          unitPriceCents: 100000,
          totalCents: 200000
        }
      ]
    },
    {
      id: 'inv_002',
      invoiceNumber: 'INV-2026-002',
      customerId: 'cust_dallas_bistro_44',
      customerName: 'Dallas Prime Bistro',
      totalAmountCents: 150000, // $1,500.00
      balanceCents: 150000,
      status: 'OPEN',
      lineItems: [
        {
          id: 'li_2',
          sku: 'ORGANIC-HEIRLOOM-TOMATO',
          description: 'Organic Heirloom Tomatoes (25lb Flat)',
          quantity: 15,
          unitPriceCents: 10000,
          totalCents: 150000
        }
      ]
    },
    {
      id: 'inv_003',
      invoiceNumber: 'INV-2026-003',
      customerId: 'cust_dallas_bistro_44',
      customerName: 'Dallas Prime Bistro',
      totalAmountCents: 500000, // $5,000.00
      balanceCents: 500000,
      status: 'OPEN',
      lineItems: [
        {
          id: 'li_3',
          sku: 'FRESH-ATLANTIC-SALMON',
          description: 'Fresh Atlantic Salmon Fillets (50lb crate)',
          quantity: 5,
          unitPriceCents: 100000,
          totalCents: 500000
        }
      ]
    }
  ];

  beforeEach(() => {
    erpStore = new ERPStore(mockInvoices);
    engine = new ReconciliationEngine(erpStore);
    saga = new CashApplicationSaga(erpStore);
  });

  test('Multi-Invoice Lump-Sum Settlement (Exact Match)', async () => {
    // Restaurant sends $3,500 lump sum covering INV-001 ($2,000) and INV-002 ($1,500)
    const settlement: PaymentSettlement = {
      paymentId: 'pay_lump_sum_8819',
      customerId: 'cust_dallas_bistro_44',
      amountCents: 350000,
      settlementRail: 'ACH',
      paymentReference: 'ACH-TRACE-998201',
      idempotencyKey: 'idemp_lump_sum_8819',
      claims: [
        { invoiceNumber: 'INV-2026-001', amountAllocatedCents: 200000 },
        { invoiceNumber: 'INV-2026-002', amountAllocatedCents: 150000 }
      ]
    };

    const result = await engine.reconcileSettlement(settlement);

    expect(result.status).toBe('PROCESSED_FULL');
    expect(result.totalSettledCents).toBe(350000);
    expect(result.totalDisputedCents).toBe(0);

    // Verify Invoices marked PAID with zero balance
    const inv1 = erpStore.getInvoice('INV-2026-001')!;
    const inv2 = erpStore.getInvoice('INV-2026-002')!;
    expect(inv1.balanceCents).toBe(0);
    expect(inv1.status).toBe('PAID');
    expect(inv2.balanceCents).toBe(0);
    expect(inv2.status).toBe('PAID');

    // Verify Double-Entry Balance Sheet
    expect(erpStore.getLedgerBalance('CASH_CLEARING')).toBe(350000);
    // Initial AR was $8,500 ($850,000c). Reduced by $3,500 -> $5,000 ($500,000c)
    expect(erpStore.getLedgerBalance('ACCOUNTS_RECEIVABLE')).toBe(500000);
  });

  test('Short-Pay Dispute Handling with Automatic Credit Memo', async () => {
    // Restaurant pays $4,500 on a $5,000 salmon invoice, deducting $500 for damaged fish
    const settlement: PaymentSettlement = {
      paymentId: 'pay_short_5521',
      customerId: 'cust_dallas_bistro_44',
      amountCents: 450000,
      settlementRail: 'CARD',
      paymentReference: 'TXN-CARD-44102',
      idempotencyKey: 'idemp_short_5521',
      claims: [
        {
          invoiceNumber: 'INV-2026-003',
          amountAllocatedCents: 450000,
          disputeAmountCents: 50000,
          disputeReason: 'DAMAGED_GOODS',
          disputeNotes: '1 case arrived bruised and warm (temp log: 48F)'
        }
      ]
    };

    const result = await engine.reconcileSettlement(settlement);

    expect(result.status).toBe('PROCESSED_WITH_DISPUTES');
    expect(result.totalSettledCents).toBe(450000);
    expect(result.totalDisputedCents).toBe(50000);

    // Invoice should be closed out as DISPUTED
    const inv3 = erpStore.getInvoice('INV-2026-003')!;
    expect(inv3.balanceCents).toBe(0);
    expect(inv3.status).toBe('DISPUTED');

    // Credit memo verified
    expect(result.creditMemos.length).toBe(1);
    expect(result.creditMemos[0].amountCents).toBe(50000);
    expect(result.creditMemos[0].reason).toBe('DAMAGED_GOODS');
    expect(result.creditMemos[0].status).toBe('PENDING_VENDOR_REVIEW');

    // Ledger accounting: Cash +$4,500, Disputed Allowance +$500, AR reduced -$5,000
    expect(erpStore.getLedgerBalance('CASH_CLEARING')).toBe(450000);
    expect(erpStore.getLedgerBalance('DISPUTED_ALLOWANCE')).toBe(50000);
  });

  test('Strict Idempotency: Duplicate payment submission does not double-apply cash', async () => {
    const settlement: PaymentSettlement = {
      paymentId: 'pay_idemp_test_1',
      customerId: 'cust_dallas_bistro_44',
      amountCents: 200000,
      settlementRail: 'ACH',
      paymentReference: 'REF-IDEMP-01',
      idempotencyKey: 'key_strictly_unique_101',
      claims: [
        { invoiceNumber: 'INV-2026-001', amountAllocatedCents: 200000 }
      ]
    };

    // First attempt
    const firstAttempt = await engine.reconcileSettlement(settlement);
    expect(firstAttempt.status).toBe('PROCESSED_FULL');
    expect(erpStore.getLedgerBalance('CASH_CLEARING')).toBe(200000);

    // Second attempt (simulating duplicate webhook / network retry)
    const secondAttempt = await engine.reconcileSettlement(settlement);
    expect(secondAttempt.status).toBe('ALREADY_PROCESSED');
    
    // Ledger balance MUST remain unchanged
    expect(erpStore.getLedgerBalance('CASH_CLEARING')).toBe(200000);
    expect(erpStore.getJournalEntries().length).toBe(1);
  });

  test('Level 3 Interchange Payload generation for Card transactions', async () => {
    const settlement: PaymentSettlement = {
      paymentId: 'pay_card_l3_test',
      customerId: 'cust_dallas_bistro_44',
      amountCents: 200000,
      settlementRail: 'CARD',
      paymentReference: 'CARD-AUTH-99128',
      idempotencyKey: 'key_l3_99128',
      claims: [
        { invoiceNumber: 'INV-2026-001', amountAllocatedCents: 200000 }
      ]
    };

    const { result, l3Payload } = await saga.executeSettlementSaga(settlement);

    expect(result.status).toBe('PROCESSED_FULL');
    expect(l3Payload).toBeDefined();
    expect(l3Payload!.customerCode).toBe('cust_dallas_bistro_44');
    expect(l3Payload!.lineItems.length).toBe(1);
    expect(l3Payload!.lineItems[0].productCode).toBe('USDA-RIBEYE-10OZ');
    expect(l3Payload!.lineItems[0].totalAmountCents).toBe(200000);
  });

  test('Rejects settlement if claim sum does not match settlement amount', async () => {
    const invalidSettlement: PaymentSettlement = {
      paymentId: 'pay_mismatch',
      customerId: 'cust_dallas_bistro_44',
      amountCents: 500000, // Stated $5,000
      settlementRail: 'ACH',
      paymentReference: 'REF-BAD-SUM',
      idempotencyKey: 'key_bad_sum',
      claims: [
        { invoiceNumber: 'INV-2026-001', amountAllocatedCents: 200000 } // Only allocated $2,000
      ]
    };

    await expect(engine.reconcileSettlement(invalidSettlement)).rejects.toThrow(
      /Claim allocation sum .* does not match settlement amount/
    );
  });

  test('Partial payment allocation with multi-invoice remainder handling and subsequent settlement', async () => {
    // Stage 1: Partial allocation across multi-invoices where INV-001 ($2,000) is paid in full,
    // and INV-002 ($1,500) receives the remaining $750 of a $2,750 payment.
    const partialSettlement: PaymentSettlement = {
      paymentId: 'pay_partial_split_001',
      customerId: 'cust_dallas_bistro_44',
      amountCents: 275000, // $2,750.00
      settlementRail: 'ACH',
      paymentReference: 'ACH-TRACE-PARTIAL-01',
      idempotencyKey: 'idemp_partial_split_001',
      claims: [
        { invoiceNumber: 'INV-2026-001', amountAllocatedCents: 200000 }, // Full allocation ($2,000.00)
        { invoiceNumber: 'INV-2026-002', amountAllocatedCents: 75000 }   // Remainder allocation ($750.00)
      ]
    };

    const result1 = await engine.reconcileSettlement(partialSettlement);

    // Verify reconciliation result metadata
    expect(result1.status).toBe('PROCESSED_FULL');
    expect(result1.totalSettledCents).toBe(275000);
    expect(result1.totalDisputedCents).toBe(0);
    expect(result1.affectedInvoices).toHaveLength(2);

    expect(result1.affectedInvoices[0]).toEqual({
      invoiceNumber: 'INV-2026-001',
      previousBalanceCents: 200000,
      newBalanceCents: 0,
      status: 'PAID'
    });

    expect(result1.affectedInvoices[1]).toEqual({
      invoiceNumber: 'INV-2026-002',
      previousBalanceCents: 150000,
      newBalanceCents: 75000,
      status: 'PARTIALLY_PAID'
    });

    // Verify invoice store balances and statuses
    const inv1 = erpStore.getInvoice('INV-2026-001')!;
    const inv2 = erpStore.getInvoice('INV-2026-002')!;
    const inv3 = erpStore.getInvoice('INV-2026-003')!;

    expect(inv1.balanceCents).toBe(0);
    expect(inv1.status).toBe('PAID');

    expect(inv2.balanceCents).toBe(75000);
    expect(inv2.status).toBe('PARTIALLY_PAID');

    // Untouched invoice remains OPEN with full original balance ($5,000)
    expect(inv3.balanceCents).toBe(500000);
    expect(inv3.status).toBe('OPEN');

    // Verify ledger balance invariants:
    // Initial AR was $8,500 (850,000c). Reduced by $2,750 (275,000c) -> $5,750 (575,000c)
    expect(erpStore.getLedgerBalance('CASH_CLEARING')).toBe(275000);
    expect(erpStore.getLedgerBalance('ACCOUNTS_RECEIVABLE')).toBe(575000);
    expect(erpStore.getLedgerBalance('DISPUTED_ALLOWANCE')).toBe(0);

    const totalOpenInvoices = erpStore.getAllInvoices().reduce((sum, inv) => sum + inv.balanceCents, 0);
    expect(totalOpenInvoices).toBe(erpStore.getLedgerBalance('ACCOUNTS_RECEIVABLE'));

    // Stage 2: Edge-case guard - Over-allocation against invoice remainder must be rejected
    const overAllocSettlement: PaymentSettlement = {
      paymentId: 'pay_overflow_err',
      customerId: 'cust_dallas_bistro_44',
      amountCents: 80000, // Attempting $800 on a $750 remaining balance
      settlementRail: 'ACH',
      paymentReference: 'ACH-TRACE-OVERFLOW',
      idempotencyKey: 'idemp_overflow_err',
      claims: [
        { invoiceNumber: 'INV-2026-002', amountAllocatedCents: 80000 }
      ]
    };

    await expect(engine.reconcileSettlement(overAllocSettlement)).rejects.toThrow(
      /Reconciliation failed: Claim for INV-2026-002 \(80000c\) exceeds open balance \(75000c\)/
    );

    // Ensure ERP store state was uncorrupted by failed pre-flight
    expect(erpStore.getInvoice('INV-2026-002')!.balanceCents).toBe(75000);
    expect(erpStore.getLedgerBalance('ACCOUNTS_RECEIVABLE')).toBe(575000);

    // Stage 3: Subsequent settlement clearing the remaining balance of INV-002 and partially funding INV-003
    const followUpSettlement: PaymentSettlement = {
      paymentId: 'pay_partial_split_002',
      customerId: 'cust_dallas_bistro_44',
      amountCents: 175000, // $1,750.00
      settlementRail: 'RTP_FEDNOW',
      paymentReference: 'FEDNOW-TRACE-PARTIAL-02',
      idempotencyKey: 'idemp_partial_split_002',
      claims: [
        { invoiceNumber: 'INV-2026-002', amountAllocatedCents: 75000 },  // Exact remainder payoff ($750.00)
        { invoiceNumber: 'INV-2026-003', amountAllocatedCents: 100000 } // Partial allocation on INV-003 ($1,000.00)
      ]
    };

    const result2 = await engine.reconcileSettlement(followUpSettlement);

    expect(result2.status).toBe('PROCESSED_FULL');
    expect(result2.totalSettledCents).toBe(175000);

    // INV-002 should now transition from PARTIALLY_PAID to PAID with 0 balance
    const inv2Updated = erpStore.getInvoice('INV-2026-002')!;
    expect(inv2Updated.balanceCents).toBe(0);
    expect(inv2Updated.status).toBe('PAID');

    // INV-003 should transition from OPEN to PARTIALLY_PAID with $4,000 balance
    const inv3Updated = erpStore.getInvoice('INV-2026-003')!;
    expect(inv3Updated.balanceCents).toBe(400000);
    expect(inv3Updated.status).toBe('PARTIALLY_PAID');

    // Verify Cumulative Ledger Integrity
    // Cash clearing: 275,000 + 175,000 = 450,000 ($4,500.00)
    // AR balance: 575,000 - 175,000 = 400,000 ($4,000.00)
    expect(erpStore.getLedgerBalance('CASH_CLEARING')).toBe(450000);
    expect(erpStore.getLedgerBalance('ACCOUNTS_RECEIVABLE')).toBe(400000);

    const finalOpenInvoices = erpStore.getAllInvoices().reduce((sum, inv) => sum + inv.balanceCents, 0);
    expect(finalOpenInvoices).toBe(erpStore.getLedgerBalance('ACCOUNTS_RECEIVABLE'));

    // Check all journal entries balance: debits == credits
    const journalEntries = erpStore.getJournalEntries();
    expect(journalEntries).toHaveLength(2);
    for (const entry of journalEntries) {
      const debits = entry.lines.reduce((s, l) => s + l.debitCents, 0);
      const credits = entry.lines.reduce((s, l) => s + l.creditCents, 0);
      expect(debits).toBe(credits);
    }
  });
});

