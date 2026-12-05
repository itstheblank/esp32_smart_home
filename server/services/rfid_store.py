"""Persistent RFID whitelist store backing the `/api/rfid` REST endpoints.

Cards are stored as `RfidCardView`-compatible dicts:
    { "uid": "C44E0307", "cardName": "Master Card",
      "ownerName": "Admin", "isActive": true,
      "registeredAt": "2026-01-01T00:00:00+00:00" }

Persistence mirrors `RuleEngine._save_rules`: an atomic temp-file write with
`os.fsync` + `os.replace` under a `threading.Lock`, so a crash never leaves a
truncated JSON file behind. When the store file does not exist yet, it is
seeded from a sibling `rfid_cards.example.json` if one is present (the
container entrypoint performs the same seeding for fresh bind-mounted
volumes); stores pointed at paths without an example sibling (e.g. tests using
`tmp_path / "rfid.json"`) start predictably empty.
"""

import copy
import json
import os
import re
import tempfile
import threading
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

EXAMPLE_SUFFIX = "rfid_cards.example.json"
UID_HEX_PATTERN = re.compile(r"^[0-9A-F]{2,16}$")
UID_STRIP_PATTERN = re.compile(r"[\s:-]+")
MAX_NAME_LENGTH = 64


class DuplicateCardError(ValueError):
    """Raised when creating a card whose normalized UID already exists."""


class RfidWhitelistStore:
    """Thread-safe CRUD store for authorized RFID cards, persisted as JSON."""

    def __init__(self, rfid_file: str):
        self.rfid_file = rfid_file
        self._cards: List[Dict] = []
        self._lock = threading.RLock()
        self._load_cards()

    # ------------------------------------------------------------------
    # Persistence
    # ------------------------------------------------------------------
    def _example_path(self) -> str:
        return os.path.join(
            os.path.dirname(os.path.abspath(self.rfid_file)), EXAMPLE_SUFFIX
        )

    def _load_cards(self) -> None:
        if not os.path.exists(self.rfid_file):
            self._seed_from_example()
            return
        try:
            with open(self.rfid_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, list):
                with self._lock:
                    self._cards = [c for c in data if isinstance(c, dict)]
                self._print(f"Loaded {len(self._cards)} RFID card(s) from {os.path.basename(self.rfid_file)}")
        except Exception as e:
            self._print(f"WARNING: Could not load RFID file ({e}). Starting with empty whitelist.")

    def _seed_from_example(self) -> None:
        """Best-effort seed from a sibling example file (default deployment layout)."""
        example = self._example_path()
        if not os.path.isfile(example):
            return
        try:
            with open(example, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, list):
                return
            cards = [c for c in data if isinstance(c, dict)]
            with self._lock:
                self._cards = copy.deepcopy(cards)
                self._save_cards()
            self._print(f"Seeded {len(cards)} RFID card(s) from {os.path.basename(example)}")
        except Exception as e:
            self._print(f"WARNING: Could not seed RFID whitelist from example ({e})")

    def _save_cards(self) -> None:
        """Atomically persists the whitelist. Caller must hold self._lock."""
        tmp_path = None
        try:
            cards_dir = os.path.dirname(os.path.abspath(self.rfid_file))
            os.makedirs(cards_dir, exist_ok=True)
            snapshot = json.dumps(self._cards, indent=2)
            fd, tmp_path = tempfile.mkstemp(
                prefix=f".{os.path.basename(self.rfid_file)}.",
                suffix=".tmp",
                dir=cards_dir,
            )
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(snapshot)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_path, self.rfid_file)
            tmp_path = None
        except Exception as e:
            self._print(f"WARNING: Could not save RFID file ({e})")
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass

    # ------------------------------------------------------------------
    # Validation
    # ------------------------------------------------------------------
    @staticmethod
    def normalize_uid(raw_uid: Any) -> str:
        """Strips spaces/colons/hyphens and upper-cases a raw UID string.

        Raises ValueError when the result is not a valid even-length hex UID
        of at least one full byte pair (e.g. 'c4 4e:03-07' -> 'C44E0307').
        """
        if not isinstance(raw_uid, str):
            raise ValueError("'uid' is required and must be a string")
        uid = UID_STRIP_PATTERN.sub("", raw_uid).upper()
        if not UID_HEX_PATTERN.fullmatch(uid):
            raise ValueError(
                "Invalid card UID: must be 2-16 hexadecimal characters "
                f"(got {raw_uid!r})"
            )
        if len(uid) < 4 or len(uid) % 2 != 0:
            raise ValueError(
                "Invalid card UID: length must be an even number of hex "
                f"digits with at least 4 characters (got {uid!r})"
            )
        return uid

    @classmethod
    def _normalize_card(cls, spec: Any) -> Dict:
        if not isinstance(spec, dict):
            raise ValueError("RFID card payload must be a JSON object")

        uid = cls.normalize_uid(spec.get("uid"))

        card_name = str(spec.get("cardName") or "").strip()
        if not card_name:
            raise ValueError("'cardName' is required")
        if len(card_name) > MAX_NAME_LENGTH:
            raise ValueError(f"'cardName' must be at most {MAX_NAME_LENGTH} characters")

        owner_raw = spec.get("ownerName")
        owner_name = "" if owner_raw is None else str(owner_raw).strip()
        if len(owner_name) > MAX_NAME_LENGTH:
            raise ValueError(f"'ownerName' must be at most {MAX_NAME_LENGTH} characters")

        is_active = spec.get("isActive", True)
        if not isinstance(is_active, bool):
            raise ValueError("'isActive' must be a boolean")

        card: Dict[str, Any] = {
            "uid": uid,
            "cardName": card_name,
            "isActive": is_active,
        }
        if owner_name:
            card["ownerName"] = owner_name
        return card

    @staticmethod
    def _registered_at() -> str:
        return datetime.now(timezone.utc).isoformat()

    # ------------------------------------------------------------------
    # CRUD API
    # ------------------------------------------------------------------
    def list_cards(self) -> List[Dict]:
        with self._lock:
            return [copy.deepcopy(c) for c in self._cards]

    def get_card(self, uid: Any) -> Optional[Dict]:
        try:
            normalized = self.normalize_uid(uid)
        except ValueError:
            return None
        with self._lock:
            for card in self._cards:
                if card.get("uid") == normalized:
                    return copy.deepcopy(card)
        return None

    def create_card(self, spec: Any) -> Dict:
        card = self._normalize_card(spec)
        with self._lock:
            if any(existing.get("uid") == card["uid"] for existing in self._cards):
                raise DuplicateCardError(f"Card with UID {card['uid']} already exists")
            card["registeredAt"] = self._registered_at()
            self._cards.append(card)
            self._save_cards()
            saved = copy.deepcopy(card)
        self._print(f"RFID card registered: {saved['uid']} ({saved['cardName']})")
        return saved

    def update_card(self, uid: Any, spec: Any) -> Optional[Dict]:
        """Partially updates cardName/ownerName/isActive; `registeredAt` is preserved."""
        normalized = self.normalize_uid(uid)
        if not isinstance(spec, dict):
            raise ValueError("RFID card payload must be a JSON object")

        with self._lock:
            for card in self._cards:
                if card.get("uid") != normalized:
                    continue
                if "cardName" in spec:
                    card_name = str(spec.get("cardName") or "").strip()
                    if not card_name:
                        raise ValueError("'cardName' must be a non-empty string")
                    if len(card_name) > MAX_NAME_LENGTH:
                        raise ValueError(
                            f"'cardName' must be at most {MAX_NAME_LENGTH} characters"
                        )
                    card["cardName"] = card_name
                if "ownerName" in spec:
                    owner_raw = spec.get("ownerName")
                    owner_name = "" if owner_raw is None else str(owner_raw).strip()
                    if len(owner_name) > MAX_NAME_LENGTH:
                        raise ValueError(
                            f"'ownerName' must be at most {MAX_NAME_LENGTH} characters"
                        )
                    if owner_name:
                        card["ownerName"] = owner_name
                    else:
                        card.pop("ownerName", None)
                if "isActive" in spec:
                    is_active = spec.get("isActive")
                    if not isinstance(is_active, bool):
                        raise ValueError("'isActive' must be a boolean")
                    card["isActive"] = is_active
                self._save_cards()
                updated = copy.deepcopy(card)
                self._print(f"RFID card updated: {updated['uid']}")
                return updated
        return None

    def delete_card(self, uid: Any) -> bool:
        try:
            normalized = self.normalize_uid(uid)
        except ValueError:
            return False
        with self._lock:
            before = len(self._cards)
            self._cards = [c for c in self._cards if c.get("uid") != normalized]
            removed = len(self._cards) < before
            if removed:
                self._save_cards()
        if removed:
            self._print(f"RFID card deleted: {normalized}")
        return removed

    @staticmethod
    def _print(message: str) -> None:
        ts = datetime.now().strftime("%H:%M:%S")
        print(f"[{ts}] [RFID] {message}")
