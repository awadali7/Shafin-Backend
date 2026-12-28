// POST /api/payments/razorpay/order: totals under ₹1 and Razorpay refusals get
// a clear message instead of the error handler's generic "Server Error".
jest.mock('../src/config/database', () => {
    const query = jest.fn();
    return { query, getClient: jest.fn(async () => ({ query, release: jest.fn() })) };
});
jest.mock('../src/config/email', () => ({}));
jest.mock('../src/controllers/notificationController', () => ({
    createNotification: jest.fn(() => Promise.resolve()),
}));
const mockCreateOrder = jest.fn();
jest.mock('../src/config/razorpay', () => ({
    ...jest.requireActual('../src/config/razorpay'),
    getRazorpayClient: () => ({ orders: { create: mockCreateOrder } }),
}));

const { query } = require('../src/config/database');
const { createRazorpayOrder } = require('../src/controllers/paymentController');
const { mockReq, mockRes, statusOf, bodyOf } = require('./helpers/userDb');

const USER_ID = '00000000-0000-4000-8000-0000000000a1';
const ORDER_ID = '00000000-0000-4000-8000-0000000000b1';

const withOrder = (total) =>
    query.mockImplementation(async (sql) => {
        if (/FROM orders/.test(sql)) {
            return { rows: [{ id: ORDER_ID, user_id: USER_ID, status: 'pending', total, payment_reference: null }] };
        }
        return { rows: [] };
    });

const startPayment = async () => {
    const res = mockRes();
    const next = jest.fn();
    await createRazorpayOrder(mockReq({ user: { id: USER_ID }, body: { order_id: ORDER_ID } }), res, next);
    return { res, next };
};

beforeEach(() => {
    query.mockReset();
    mockCreateOrder.mockReset();
    process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
    process.env.RAZORPAY_KEY_SECRET = 'test-secret';
    jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

test('a total under ₹1 is refused with a clear message, without asking Razorpay', async () => {
    withOrder('0.99');
    const { res, next } = await startPayment();
    expect(statusOf(res)).toBe(400);
    expect(bodyOf(res)).toMatchObject({ code: 'AMOUNT_BELOW_MINIMUM' });
    expect(bodyOf(res).message).toContain('₹1');
    expect(mockCreateOrder).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
});

test('₹1 goes to Razorpay as 100 paise', async () => {
    withOrder('1.00');
    mockCreateOrder.mockResolvedValue({ id: 'order_rzp1', currency: 'INR' });
    const { res } = await startPayment();
    expect(statusOf(res)).toBe(200);
    expect(mockCreateOrder).toHaveBeenCalledWith(expect.objectContaining({ amount: 100, currency: 'INR' }));
    expect(bodyOf(res).data).toMatchObject({ razorpay_order_id: 'order_rzp1', amount: 100 });
});

test('a Razorpay refusal passes its reason on instead of "Server Error"', async () => {
    withOrder('250.00');
    // The SDK rejects with a plain object, as in the server log
    mockCreateOrder.mockRejectedValue({
        statusCode: 400,
        error: { code: 'BAD_REQUEST_ERROR', description: 'Order amount less than minimum amount allowed' },
    });
    const { res, next } = await startPayment();
    expect(statusOf(res)).toBe(502);
    expect(bodyOf(res)).toMatchObject({
        code: 'PAYMENT_PROVIDER_ERROR',
        message: 'The payment could not be started: Order amount less than minimum amount allowed',
    });
    expect(next).not.toHaveBeenCalled();
});

test('other errors still go to the error handler', async () => {
    withOrder('250.00');
    mockCreateOrder.mockRejectedValue(new Error('socket hang up'));
    const { next } = await startPayment();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'socket hang up' }));
});
