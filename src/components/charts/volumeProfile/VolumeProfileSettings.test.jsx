import React from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import IndicatorsBtns from '../pixiChart/components/IndicatorsBtns';
import { createVolumeProfileIndicator } from './volumeProfileOptions';

jest.mock('../../StratBuilder/components', () => ({
    IconButton: ({ title, onClick, onContextMenu, rIcon }) => <button title={title} onClick={onClick} onContextMenu={onContextMenu}>{rIcon}</button>,
}));
jest.mock('../pixiChart/components/ColorSchemeEditor', () => () => null);
jest.mock('../pixiChart/components/Input', () => () => null);
afterEach(cleanup);

it('opens profile settings, enables custom count, blocks invalid counts, and applies edited values', () => {
    const toggleIndicator = jest.fn(), updateIndicatorOptions = jest.fn();
    render(<IndicatorsBtns indicators={[createVolumeProfileIndicator(null)]} toggleIndicator={toggleIndicator} updateIndicatorOptions={updateIndicatorOptions} />);
    fireEvent.click(screen.getByTitle('Volume Profile'));
    expect(toggleIndicator).toHaveBeenCalledWith('volumeProfile');
    fireEvent.contextMenu(screen.getByTitle('Volume Profile'));
    const count = screen.getByLabelText('Bin count');
    expect(count.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Bins'), { target: { value: 'custom' } });
    expect(count.disabled).toBe(false);
    fireEvent.change(count, { target: { value: '2.5' } });
    fireEvent.click(screen.getByText('Apply'));
    expect(updateIndicatorOptions).not.toHaveBeenCalled();
    fireEvent.change(count, { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Volume display'), { target: { value: 'delta' } });
    fireEvent.change(screen.getByLabelText('Executed ask volume'), { target: { value: '#123456' } });
    fireEvent.change(screen.getByLabelText('Pan / zoom settle delay (ms; 0 = every frame)'), { target: { value: '1000' } });
    fireEvent.click(screen.getByText('Apply'));
    expect(updateIndicatorOptions).toHaveBeenCalledWith('volumeProfile', expect.objectContaining({ binMode: 'custom', binCount: 10, displayMode: 'delta', askColor: '#123456', updateDelayMs: 1000 }));
    expect(screen.queryByText('Apply')).toBeNull();
});
