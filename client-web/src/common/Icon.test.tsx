import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Icon } from '@/common/Icon';

describe('Icon', () => {
  it('applies compact frameless mode for inline micro telemetry sizes (<=16px)', () => {
    const { container } = render(<Icon iconKey="ray_receiver" color="#38e2d0" size={14} />);
    const el = container.querySelector('.sw-icon') as HTMLElement;
    expect(el).toBeTruthy();
    expect(el.className).toContain('sw-icon--compact');
    expect(el.style.borderColor).toBe('');
    expect(el.style.boxShadow).toBe('');
    expect(el).toHaveAttribute('aria-hidden', 'true');
  });

  it('preserves framed tactical emblem styling for larger icons (>16px) and exposes img role when labeled', () => {
    render(<Icon iconKey="tesla_tower" color="#f2b857" size={24} label="电力塔" />);
    const el = screen.getByRole('img', { name: '电力塔' });
    expect(el.className).toContain('sw-icon');
    expect(el.className).not.toContain('sw-icon--compact');
    expect(el.style.borderColor).not.toBe('');
    expect(el.style.boxShadow).not.toBe('');
  });
});
