"""Tests for server/services/rfid_store.py and the /api/rfid REST endpoints.

Covers CRUD, UID normalization, invalid UID rejection, duplicate POST -> 409,
persistence across restart, CORS headers + OPTIONS preflight, and the /rules
HTML page. HTTP tests exercise the real handler through a live
ThreadedHTTPServer (same harness as test_api_controller.py).
"""

import json
import threading
import urllib.error
import urllib.request
from http.server import HTTPServer
from socketserver import ThreadingMixIn
from unittest.mock import MagicMock

import pytest

from controllers.api_controller import ApiController
from services.rfid_store import DuplicateCardError, RfidWhitelistStore


@pytest.fixture
def store(tmp_path):
    """Fresh store per test: tmp_path has no rfid_cards.example.json sibling,
    so the store starts predictably empty."""
    return RfidWhitelistStore(rfid_file=str(tmp_path / "rfid.json"))


def _spec(uid="C44E0307", cardName="Master Card", **overrides):
    spec = {"uid": uid, "cardName": cardName}
    spec.update(overrides)
    return spec


class TestRfidStore:
    def test_create_and_list_cards(self, store):
        card = store.create_card(_spec(ownerName="Admin Root"))
        assert card["uid"] == "C44E0307"
        assert card["cardName"] == "Master Card"
        assert card["ownerName"] == "Admin Root"
        assert card["isActive"] is True
        assert "registeredAt" in card

        cards = store.list_cards()
        assert len(cards) == 1
        assert cards[0]["uid"] == "C44E0307"

    def test_uid_normalization(self, store):
        card = store.create_card(_spec(uid="c4 4e:03-07"))
        assert card["uid"] == "C44E0307"

        fetched = store.get_card("  c4:4e 03-07 ")
        assert fetched is not None
        assert fetched["uid"] == "C44E0307"

    def test_invalid_uid_rejected(self, store):
        for bad in ("", "XYZ123", "C44E030", "AB", "C44E030Z", 123, None):
            with pytest.raises(ValueError):
                store.create_card(_spec(uid=bad))
        assert store.list_cards() == []

    def test_card_name_required_and_bounded(self, store):
        with pytest.raises(ValueError):
            store.create_card(_spec(cardName="   "))
        with pytest.raises(ValueError):
            store.create_card(_spec(cardName="x" * 65))
        card = store.create_card(_spec(cardName="  Padded  "))
        assert card["cardName"] == "Padded"

    def test_owner_name_optional_and_bounded(self, store):
        card = store.create_card(_spec())
        assert "ownerName" not in card
        with pytest.raises(ValueError):
            store.create_card(_spec(ownerName="x" * 65))

    def test_is_active_must_be_bool(self, store):
        with pytest.raises(ValueError):
            store.create_card(_spec(isActive="yes"))
        card = store.create_card(_spec(isActive=False))
        assert card["isActive"] is False

    def test_duplicate_uid_rejected(self, store):
        store.create_card(_spec())
        with pytest.raises(DuplicateCardError):
            store.create_card(_spec(uid="c44e0307", cardName="Copy"))
        assert len(store.list_cards()) == 1

    def test_update_card_preserves_registered_at(self, store):
        created = store.create_card(_spec())
        updated = store.update_card("c44e0307", {"cardName": "Renamed", "isActive": False})
        assert updated["cardName"] == "Renamed"
        assert updated["isActive"] is False
        assert updated["registeredAt"] == created["registeredAt"]

    def test_update_card_owner_removal(self, store):
        store.create_card(_spec(ownerName="Admin"))
        updated = store.update_card("C44E0307", {"ownerName": "   "})
        assert "ownerName" not in updated

    def test_update_missing_card_returns_none(self, store):
        assert store.update_card("DEADBEEF", {"isActive": False}) is None

    def test_update_invalid_payload_rejected(self, store):
        store.create_card(_spec())
        with pytest.raises(ValueError):
            store.update_card("C44E0307", {"cardName": ""})
        with pytest.raises(ValueError):
            store.update_card("C44E0307", {"isActive": "true"})
        with pytest.raises(ValueError):
            store.update_card("C44E0307", "not a dict")

    def test_delete_card(self, store):
        store.create_card(_spec())
        assert store.delete_card("c4:4e 03-07") is True
        assert store.list_cards() == []
        assert store.delete_card("C44E0307") is False
        assert store.delete_card("bogus!") is False

    def test_persistence_across_restart(self, tmp_path):
        path = str(tmp_path / "rfid.json")
        store = RfidWhitelistStore(rfid_file=path)
        store.create_card(_spec(ownerName="Admin"))
        store.update_card("C44E0307", {"isActive": False})

        reloaded = RfidWhitelistStore(rfid_file=path)
        cards = reloaded.list_cards()
        assert len(cards) == 1
        assert cards[0]["uid"] == "C44E0307"
        assert cards[0]["ownerName"] == "Admin"
        assert cards[0]["isActive"] is False

    def test_corrupt_file_starts_empty(self, tmp_path):
        path = tmp_path / "rfid.json"
        path.write_text("{not json", encoding="utf-8")
        store = RfidWhitelistStore(rfid_file=str(path))
        assert store.list_cards() == []

    def test_seeds_from_example_sibling(self, tmp_path):
        (tmp_path / "rfid_cards.example.json").write_text(
            json.dumps([{"uid": "AABBCCDD", "cardName": "Example", "isActive": True}]),
            encoding="utf-8",
        )
        store = RfidWhitelistStore(rfid_file=str(tmp_path / "rfid_cards.json"))
        assert [c["uid"] for c in store.list_cards()] == ["AABBCCDD"]
        # The seed is persisted to the runtime file too.
        assert (tmp_path / "rfid_cards.json").exists()

    def test_custom_path_without_example_starts_empty(self, tmp_path):
        (tmp_path / "rfid_cards.example.json").write_text(
            json.dumps([{"uid": "AABBCCDD", "cardName": "Example"}]), encoding="utf-8"
        )
        store = RfidWhitelistStore(rfid_file=str(tmp_path / "other" / "rfid.json"))
        assert store.list_cards() == []

    def test_concurrent_creates_are_thread_safe(self, tmp_path):
        store = RfidWhitelistStore(rfid_file=str(tmp_path / "rfid.json"))
        errors = []

        def worker(i):
            try:
                store.create_card(_spec(uid=f"AA0{i:02d}0{i:02d}", cardName=f"Card {i}"))
            except Exception as e:  # pragma: no cover - collected below
                errors.append(e)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        assert not errors
        assert len(store.list_cards()) == 10


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True


@pytest.fixture
def api(tmp_path):
    """Live HTTP server with a real RfidWhitelistStore on a tmp file (fresh per test)."""
    store = RfidWhitelistStore(rfid_file=str(tmp_path / "rfid.json"))

    mqtt = MagicMock()
    mqtt.broker_host = "127.0.0.1"
    mqtt.broker_port = 1883
    mqtt.connected = True

    Handler = type("TestRfidApiController", (ApiController,), {"rfid_store": store, "mqtt_service": mqtt})

    server = ThreadedHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    yield {"base": f"http://127.0.0.1:{port}", "store": store}

    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
    assert not thread.is_alive()


def _request(base, path, method="GET", body=None):
    req = urllib.request.Request(base + path, method=method)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req.add_header("Content-Type", "application/json")
        req.add_header("Content-Length", str(len(data)))
    try:
        with urllib.request.urlopen(req, data=data, timeout=5) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


class TestRfidApi:
    def test_get_empty_list(self, api):
        status, _, body = _request(api["base"], "/api/rfid")
        assert status == 200
        assert json.loads(body) == []

    def test_create_and_get_card(self, api):
        status, _, body = _request(api["base"], "/api/rfid", method="POST", body=_spec(ownerName="Admin"))
        assert status == 201
        payload = json.loads(body)
        assert payload["status"] == "ok"
        assert payload["card"]["uid"] == "C44E0307"

        status, _, body = _request(api["base"], "/api/rfid")
        cards = json.loads(body)
        assert status == 200
        assert [c["uid"] for c in cards] == ["C44E0307"]

    def test_create_duplicate_returns_409(self, api):
        status, _, _ = _request(api["base"], "/api/rfid", method="POST", body=_spec())
        assert status == 201
        status, _, body = _request(api["base"], "/api/rfid", method="POST", body=_spec(uid="c44e0307", cardName="Copy"))
        assert status == 409
        assert "already exists" in json.loads(body)["message"]

    def test_create_invalid_returns_400(self, api):
        status, _, body = _request(api["base"], "/api/rfid", method="POST", body=_spec(uid="nothex!"))
        assert status == 400
        assert json.loads(body)["status"] == "error"

        status, _, body = _request(api["base"], "/api/rfid", method="POST", body=_spec(cardName=""))
        assert status == 400

    def test_put_updates_card(self, api):
        _request(api["base"], "/api/rfid", method="POST", body=_spec())
        status, _, body = _request(api["base"], "/api/rfid/C44E0307", method="PUT", body={"isActive": False})
        assert status == 200
        assert json.loads(body)["card"]["isActive"] is False

        # Normalized + percent-encoded UIDs address the same card.
        status, _, body = _request(api["base"], "/api/rfid/c4%3A4e%200307", method="PUT", body={"cardName": "Renamed"})
        assert status == 200
        assert json.loads(body)["card"]["cardName"] == "Renamed"

    def test_put_missing_card_returns_404(self, api):
        status, _, body = _request(api["base"], "/api/rfid/DEADBEEF", method="PUT", body={"isActive": True})
        assert status == 404

    def test_put_invalid_payload_returns_400(self, api):
        _request(api["base"], "/api/rfid", method="POST", body=_spec())
        status, _, body = _request(api["base"], "/api/rfid/C44E0307", method="PUT", body={"isActive": "nope"})
        assert status == 400

    def test_delete_card(self, api):
        _request(api["base"], "/api/rfid", method="POST", body=_spec())
        status, _, _ = _request(api["base"], "/api/rfid/C44E0307", method="DELETE")
        assert status == 200
        status, _, body = _request(api["base"], "/api/rfid/C44E0307", method="DELETE")
        assert status == 404
        assert json.loads(body)["message"] == "RFID card not found"

    def test_rfid_store_unavailable_returns_503(self, api):
        Handler = type("NoStoreController", (ApiController,), {"rfid_store": None})
        server = ThreadedHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{port}"
            status, _, _ = _request(base, "/api/rfid")
            assert status == 503
            status, _, _ = _request(base, "/api/rfid", method="POST", body=_spec())
            assert status == 503
            status, _, _ = _request(base, "/api/rfid/C44E0307", method="PUT", body={})
            assert status == 503
            status, _, _ = _request(base, "/api/rfid/C44E0307", method="DELETE")
            assert status == 503
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)

    def test_rules_page_serves_cleanly(self, api):
        status, headers, body = _request(api["base"], "/rules")
        assert status == 200
        assert headers["Content-Type"].startswith("text/html")
        assert b"RFID" in body


class TestCorsHeaders:
    """Phase 5C (Task C3): CORS defaults to NO cross-origin allowed; the
    wildcard is an explicit legacy opt-in."""

    def test_options_preflight_has_no_origin_header_by_default(self, api):
        status, headers, body = _request(api["base"], "/api/rfid", method="OPTIONS")
        assert status == 204
        assert body == b""
        assert "Access-Control-Allow-Origin" not in headers
        assert headers["Access-Control-Allow-Methods"] == "GET, POST, PUT, DELETE, OPTIONS"
        assert headers["Access-Control-Allow-Headers"] == "Content-Type, Authorization"

    def test_json_responses_carry_no_cors_header_by_default(self, api):
        for path in ("/api/rfid", "/api/info"):
            status, headers, _ = _request(api["base"], path)
            assert status in (200, 503)
            assert "Access-Control-Allow-Origin" not in headers

    def test_error_responses_carry_no_cors_header_by_default(self, api):
        status, headers, _ = _request(api["base"], "/api/rfid", method="POST", body=_spec(uid="bad!"))
        assert status == 400
        assert "Access-Control-Allow-Origin" not in headers

    @pytest.fixture
    def wildcard_api(self, tmp_path):
        """Legacy-style handler with an explicit CORS_ALLOWED_ORIGINS="*"."""
        store = RfidWhitelistStore(rfid_file=str(tmp_path / "rfid.json"))
        mqtt = MagicMock()
        mqtt.broker_host = "127.0.0.1"
        mqtt.broker_port = 1883
        mqtt.connected = True
        Handler = type(
            "WildcardRfidApiController",
            (ApiController,),
            {"rfid_store": store, "mqtt_service": mqtt, "cors_allowed_origins": "*"},
        )
        server = ThreadedHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        yield {"base": f"http://127.0.0.1:{port}"}
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        assert not thread.is_alive()

    def test_explicit_wildcard_opt_in_carry_cors_header(self, wildcard_api):
        status, headers, _ = _request(wildcard_api["base"], "/api/rfid")
        assert status == 200
        assert headers.get("Access-Control-Allow-Origin") == "*"
