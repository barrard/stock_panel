import API from './API';

jest.mock('react-redux-toastr', () => ({ toastr: {} }));
jest.mock('../redux/actions/stock_actions.js', () => ({}));
jest.mock('../redux/actions/user_actions.js', () => ({}));
jest.mock('d3-fetch', () => ({ csv: jest.fn() }));

const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

test('minute history helper sends millisecond bounds and forwards cancellation', async () => {
    const controller = new AbortController();
    global.fetch = jest.fn(async () => ({ ok: true, text: async () => JSON.stringify({ schemaVersion: 1 }) }));
    const result = await API.rapi_requestVolumeProfileHistory({ symbol: 'ES', exchange: 'CME', startMs: 1000, endMs: 2000, signal: controller.signal });
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/API/rapi/volume-profile/history/ES/CME?startMs=1000&endMs=2000'),
        { method: 'GET', signal: controller.signal });
    expect(result).toEqual({ schemaVersion: 1 });
});

test('history HTTP failures remain errors instead of becoming empty coverage', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 503, text: async () => JSON.stringify({ error: 'Database unavailable' }) }));
    await expect(API.rapi_requestVolumeProfileHistory({ symbol: 'ES', exchange: 'CME', startMs: 1000, endMs: 2000 }))
        .rejects.toThrow('Database unavailable');
});

test('history aborts propagate to the caller', async () => {
    const error = Object.assign(new Error('Cancelled'), { name: 'AbortError' });
    global.fetch = jest.fn(async () => { throw error; });
    await expect(API.rapi_requestVolumeProfileHistory({ symbol: 'ES', exchange: 'CME', startMs: 1000, endMs: 2000 })).rejects.toBe(error);
});
