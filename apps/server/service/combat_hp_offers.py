"""Stage and review the final HP of uniquely linked player characters."""
from collections import defaultdict
from typing import Any

from core_table.combat import CombatPhase
from database.models import CombatEncounter, Entity, SessionCharacter, VirtualTable
from service.character_schema import CharacterStats
from sqlalchemy import or_
from sqlalchemy.orm import Session


def stage_combat_hp_offers(db: Session, encounter: CombatEncounter, combatants: list[dict[str, Any]]) -> None:
    """Record the latest completed result while the combat transaction owns the session."""
    by_character: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for actor in combatants:
        character_id = actor.get("character_id")
        if isinstance(character_id, str) and character_id:
            by_character[character_id].append(actor)
    if not by_character:
        return

    links = set(db.query(Entity.character_id, Entity.sprite_id).join(VirtualTable, Entity.table_id == VirtualTable.id)
        .filter(VirtualTable.session_id == encounter.session_id, VirtualTable.table_id == encounter.table_id,
                Entity.character_id.in_(by_character)).all())
    sources = db.query(SessionCharacter).filter(
        SessionCharacter.session_id == encounter.session_id,
        SessionCharacter.character_id.in_(by_character),
        SessionCharacter.archived_at.is_(None),
    ).order_by(SessionCharacter.id).with_for_update().all()
    for source in sources:
        actors = by_character[source.character_id]
        source.combat_hp_offer = None
        if len(actors) != 1:
            continue
        actor = actors[0]
        hp = actor.get("hp")
        if (actor.get("is_npc") is False and isinstance(hp, int) and not isinstance(hp, bool)
                and 0 <= hp <= 1_000_000 and (source.character_id, actor.get("entity_id")) in links):
            source.combat_hp_offer = {"encounter_id": encounter.encounter_id, "hp": hp}


def review_combat_hp(db: Session, source: SessionCharacter, document: dict[str, Any]) -> dict[str, Any] | None:
    """Return the version-bound review while there is no active encounter."""
    offer = source.combat_hp_offer
    if not isinstance(offer, dict):
        return None
    hp, encounter_id = offer.get("hp"), offer.get("encounter_id")
    stats = CharacterStats.model_validate((document.get("data") or {}).get("stats") or {})
    if (not isinstance(encounter_id, str) or not encounter_id or type(hp) is not int
            or stats.max_hp is None or not 0 <= hp <= stats.max_hp or hp == stats.hp):
        return None
    if db.query(CombatEncounter.id).filter(
        CombatEncounter.session_id == source.session_id,
        CombatEncounter.ended_at.is_(None),
        or_(CombatEncounter.phase.notin_((CombatPhase.INACTIVE, CombatPhase.ENDED)), CombatEncounter.phase.is_(None)),
    ).first() is not None:
        return None
    return {"encounter_id": encounter_id, "hp": hp, "current_hp": stats.hp, "version": source.version}
