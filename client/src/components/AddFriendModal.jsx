import { useState } from 'react';
import { api } from '../api';
import UrlReveal from './UrlReveal';

// Two ways in, and no name to type: paste the link a friend sent (their
// Marquee says who they are), or make a link for them (they get their name
// once they paste it and connect).
export default function AddFriendModal({ onClose, onChanged }) {
  const [step, setStep] = useState('choose'); // choose | paste | connected | make
  const [theirUrl, setTheirUrl] = useState('');
  const [added, setAdded] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  // An accidental tap outside must not lose a link that is shown only once,
  // or a half-pasted one.
  function onBackdrop() {
    if (step === 'make' || theirUrl.trim()) return;
    onClose();
  }

  async function add(body) {
    setBusy(true);
    setErr(null);
    try {
      const created = await api.addFriend(body);
      setAdded(created);
      onChanged?.();
      return created;
    } catch (e) {
      setErr(e.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function connect() {
    if (!theirUrl.trim()) return;
    if (await add({ friend_url: theirUrl.trim() })) setStep('connected');
  }

  async function makeLink() {
    setStep('make');
    if (!added) await add({});
  }

  function back() {
    setErr(null);
    setStep('choose');
  }

  const name = added?.display_name;

  return (
    <div className="sheet-backdrop" onClick={onBackdrop}>
      <div className="sheet friends-sheet" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <button className="sheet-close" onClick={onClose} aria-label="Close">✕</button>

        {step === 'choose' && (
          <>
            <header className="friends-modal-head">
              <h2 className="friends-modal-title">Add a friend</h2>
              <p className="friends-modal-sub">Link your Marquee with a friend&rsquo;s. A private link does it: no accounts.</p>
            </header>
            <div className="af-pick">
              <button type="button" className="af-card" onClick={() => setStep('paste')}>
                <span className="af-ico" aria-hidden="true">⤓</span>
                <span>
                  <span className="af-card-t">Paste their link</span>
                  <span className="af-card-s">They sent you a link that starts with tailcat://</span>
                </span>
              </button>
              <button type="button" className="af-card" onClick={makeLink}>
                <span className="af-ico" aria-hidden="true">⤒</span>
                <span>
                  <span className="af-card-t">Make a link for them</span>
                  <span className="af-card-s">Send it to them. Once they paste it, you are connected.</span>
                </span>
              </button>
            </div>
          </>
        )}

        {step === 'paste' && (
          <>
            <button type="button" className="mf-back" onClick={back} disabled={busy}>‹ Back</button>
            <header className="friends-modal-head">
              <h2 className="friends-modal-title">Paste their link</h2>
              <p className="friends-modal-sub">Marquee finds out who it is from the link.</p>
            </header>
            {err && <div className="error-banner">{err}</div>}
            <div className="friends-form">
              <textarea
                className="friends-textarea"
                rows={5}
                value={theirUrl}
                onChange={(e) => setTheirUrl(e.target.value)}
                placeholder="tailcat://…"
                autoFocus
              />
              <button type="button" className="friends-primary" onClick={connect} disabled={busy || !theirUrl.trim()}>
                {busy ? 'Connecting…' : 'Connect'}
              </button>
            </div>
          </>
        )}

        {step === 'connected' && added && (
          <>
            <div className="af-done">
              <div className="af-done-ava">{(name || '?').slice(0, 1).toUpperCase()}</div>
              {added.connected ? (
                <>
                  <div className="af-done-title">Connected to {name || 'your friend'}</div>
                  <div className="af-done-sub">
                    {name ? `${name}’s` : 'Their'} films show up in Friends in a moment. Marquee sent{' '}
                    {name || 'them'} your link too, so there is nothing to send back.
                  </div>
                </>
              ) : (
                <>
                  <div className="af-done-title">Added</div>
                  <div className="af-done-sub">
                    Their Marquee did not answer yet. It keeps trying, and they will appear under their own name once it
                    does.
                  </div>
                </>
              )}
            </div>
            <div className="friends-form af-done-actions">
              <button type="button" className="friends-primary" onClick={onClose}>Done</button>
            </div>
          </>
        )}

        {step === 'make' && (
          <>
            {!added && <button type="button" className="mf-back" onClick={back} disabled={busy}>‹ Back</button>}
            <header className="friends-modal-head">
              <h2 className="friends-modal-title">Your link for them</h2>
              <p className="friends-modal-sub">Send it privately, or let them scan it. It is shown only once.</p>
            </header>
            {err && <div className="error-banner">{err}</div>}
            {added ? (
              <div className="friends-form">
                <UrlReveal url={added.my_url} />
                <div className="af-wait">
                  <span className="af-dot" />
                  Waiting for them to paste it. They will appear under their own name.
                </div>
                <button type="button" className="friends-secondary" onClick={onClose}>Done</button>
              </div>
            ) : (
              !err && <div className="friends-empty">Making your link&hellip;</div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
