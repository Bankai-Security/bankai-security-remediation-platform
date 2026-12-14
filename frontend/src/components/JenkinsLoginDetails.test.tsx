import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import JenkinsLoginDetails, { type JenkinsLoginBridge } from './JenkinsLoginDetails';

function bridge(overrides: Partial<JenkinsLoginBridge> = {}): JenkinsLoginBridge {
  return {
    getJenkinsLogin: vi.fn().mockResolvedValue({ url: 'http://localhost:8085', username: 'bankai-admin', password: 's3cret-pass' }),
    copyJenkinsPassword: vi.fn().mockResolvedValue({ copied: true, clearsInSeconds: 60 }),
    openJenkinsInBrowser: vi.fn().mockResolvedValue({ opened: true }),
    ...overrides,
  };
}

describe('JenkinsLoginDetails', () => {
  afterEach(() => vi.useRealTimers());

  it('shows the address and username, with the password masked until asked for', () => {
    const api = bridge();
    render(<JenkinsLoginDetails bridge={api} url="http://localhost:8085" username="bankai-admin" />);
    expect(screen.getByText('http://localhost:8085')).toBeInTheDocument();
    expect(screen.getByText('bankai-admin')).toBeInTheDocument();
    expect(screen.getByTestId('jenkins-password')).toHaveTextContent('••••');
    expect(api.getJenkinsLogin).not.toHaveBeenCalled();
  });

  it('reveals the password on Show and masks it again after 30 seconds', async () => {
    vi.useFakeTimers();
    render(<JenkinsLoginDetails bridge={bridge()} url="http://localhost:8085" username="bankai-admin" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show' })); });
    expect(screen.getByTestId('jenkins-password')).toHaveTextContent('s3cret-pass');
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(screen.getByTestId('jenkins-password')).not.toHaveTextContent('s3cret-pass');
  });

  it('copies the password inside Desktop without receiving it', async () => {
    const api = bridge();
    render(<JenkinsLoginDetails bridge={api} url="http://localhost:8085" username="bankai-admin" />);
    const copies = screen.getAllByRole('button', { name: 'Copy' });
    await act(async () => { fireEvent.click(copies[copies.length - 1]); });
    expect(api.copyJenkinsPassword).toHaveBeenCalled();
    expect(api.getJenkinsLogin).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('clears from the clipboard in 60 s');
  });

  it('opens Jenkins in the browser and reports Desktop errors plainly', async () => {
    const api = bridge({ getJenkinsLogin: vi.fn().mockRejectedValue(new Error("Error invoking remote method 'bankai:jenkins-get-login': Error: Bankai shows sign-in details only for the Jenkins it set up on this computer.")) });
    render(<JenkinsLoginDetails bridge={api} url="http://localhost:8085" username="bankai-admin" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open in browser' }));
    expect(api.openJenkinsInBrowser).toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show' })); });
    expect(screen.getByRole('alert')).toHaveTextContent(/^Bankai shows sign-in details only/);
  });
});
