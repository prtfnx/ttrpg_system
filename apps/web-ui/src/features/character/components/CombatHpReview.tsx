import { useOptionalProtocol } from '@lib/api';
import { onProtocolEvent } from '@lib/websocket/protocolEvents';
import { useEffect, useRef, useState } from 'react';

interface CombatHpOffer {
  encounter_id: string;
  hp: number;
  current_hp: number | null;
  version: number;
}

export function CombatHpReview({ characterId, ownerId }: { characterId: string; ownerId: number }) {
  const context = useOptionalProtocol();
  const protocol = context?.protocol;
  const pending = useRef<{ id: string; kind: 'review' | 'save' } | null>(null);
  const [offer, setOffer] = useState<CombatHpOffer | null>(null);
  const [status, setStatus] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => onProtocolEvent('character-combat-hp-response', ({ requestId, data }) => {
    const request = pending.current;
    if (request?.id !== requestId) return;
    if (data.outcome === 'unknown') {
      setStatus('Checking whether combat HP was saved.');
      return;
    }
    pending.current = null;
    setSaving(false);
    if (data.success !== true) {
      setOffer(null);
      setStatus(typeof data.error === 'string' ? data.error : 'Combat HP could not be loaded or saved.');
    } else if (request.kind === 'save') {
      setOffer(null);
      setStatus('Combat HP saved.');
    } else {
      const review = (data.combat_hp_review ?? null) as CombatHpOffer | null;
      setOffer(review);
      setStatus(review ? '' : 'No combat HP change is available to review.');
    }
  }), []);

  if (!protocol || protocol.getUserId() !== ownerId) return null;
  const connected = context?.isConnected === true;

  const review = () => {
    const id = protocol.requestCombatHpReview(characterId);
    pending.current = id ? { id, kind: 'review' } : null;
    setOffer(null);
    setStatus(id ? 'Loading combat HP.' : 'Could not request a combat HP review.');
  };

  const save = () => {
    if (!offer) return;
    const id = protocol.saveCombatHp(characterId, offer.encounter_id, offer.version);
    if (id) {
      pending.current = { id, kind: 'save' };
      setSaving(true);
      setStatus('Saving combat HP.');
    } else {
      setStatus('Could not send the combat HP save.');
    }
  };

  return (
    <section aria-label="Combat HP">
      <button type="button" disabled={!connected || saving} onClick={review}>Review combat HP</button>
      {offer && (
        <>
          <p>Sheet HP {offer.current_hp ?? 'unset'} · Final combat HP {offer.hp}</p>
          <button type="button" disabled={!connected || saving} onClick={save}>Save combat HP</button>
        </>
      )}
      {status && <p role="status">{status}</p>}
    </section>
  );
}
