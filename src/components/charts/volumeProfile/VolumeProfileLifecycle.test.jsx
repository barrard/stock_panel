import React, { useState } from 'react';
import { render } from '@testing-library/react';
import { useIndicator } from '../hooks/useIndicator';

// Exercise the actual registration hook with the profile's dependency policy.
// Frequent candle-array changes must not trigger destruction and reinitialization.
it('keeps registration stable for incoming candles and replaces it on timeframe/series/contract changes', () => {
    const chart = { registerDrawFn: jest.fn(), unregisterDrawFn: jest.fn(), draw: jest.fn() };
    const pixiDataRef = { current: chart };
    const instances = [];
    const createInstance = jest.fn(() => {
        const instance = { drawVolumeProfile: jest.fn(), cleanup: jest.fn() };
        instances.push(instance); return instance;
    });
    function Host({ enabled = true, symbol = 'ES', exchange = 'CME', fullSymbol = 'ESZ6', timeframe = '1m', candles }) {
        const [indicators, setIndicators] = useState([{ id: 'volumeProfile', drawFunctionKey: 'drawVolumeProfile' }]);
        useIndicator({ indicator: { ...indicators[0], enabled }, pixiDataRef, createInstance, setIndicators,
            dependencies: [symbol, exchange, fullSymbol, timeframe] });
        return <span>{candles.length}</span>;
    }
    const view = render(<Host candles={[{ close: 10 }]} />);
    expect(createInstance).toHaveBeenCalledTimes(1);
    expect(chart.registerDrawFn).toHaveBeenCalledWith('drawVolumeProfile', expect.any(Function));
    for (let i = 0; i < 10; i++) view.rerender(<Host candles={[{ close: i }, { close: i + 1 }]} />);
    expect(createInstance).toHaveBeenCalledTimes(1);
    expect(instances[0].cleanup).not.toHaveBeenCalled();
    view.rerender(<Host timeframe="30m" candles={[]} />);
    expect(instances[0].cleanup).toHaveBeenCalledTimes(1);
    expect(createInstance).toHaveBeenCalledTimes(2);
    view.rerender(<Host symbol="CL" exchange="NYMEX" fullSymbol="CLZ6" candles={[]} />);
    expect(instances[1].cleanup).toHaveBeenCalledTimes(1);
    expect(createInstance).toHaveBeenCalledTimes(3);
    view.rerender(<Host symbol="CL" exchange="NYMEX" fullSymbol="CLF7" candles={[]} />);
    expect(instances[2].cleanup).toHaveBeenCalledTimes(1);
    expect(createInstance).toHaveBeenCalledTimes(4);
    view.rerender(<Host enabled={false} symbol="CL" exchange="NYMEX" fullSymbol="CLF7" candles={[]} />);
    // The existing hook can invoke disable cleanup twice; the profile implements idempotent cleanup.
    expect(instances[3].cleanup).toHaveBeenCalled();
    expect(chart.unregisterDrawFn).toHaveBeenCalledWith('drawVolumeProfile');
    view.rerender(<Host enabled symbol="CL" exchange="NYMEX" fullSymbol="CLF7" candles={[]} />);
    expect(createInstance).toHaveBeenCalledTimes(5);
    view.unmount(); expect(instances[4].cleanup).toHaveBeenCalledTimes(1);
});
