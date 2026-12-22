from __future__ import annotations

from mlr_backend.audit.hashchain import row_hash, verify_chain


def test_row_hash_is_deterministic_and_order_independent_for_payload():
    a = row_hash("", review_id="r1", event_type="review_created", created_at="t0", payload={"b": 2, "a": 1})
    b = row_hash("", review_id="r1", event_type="review_created", created_at="t0", payload={"a": 1, "b": 2})
    assert a == b
    assert len(a) == 64


def test_chain_links_and_verifies():
    rows = []
    prev = ""
    for i in range(3):
        h = row_hash(prev, review_id=f"r{i}", event_type="e", created_at=f"t{i}", payload={"i": i})
        rows.append({"prev_hash": prev, "row_hash": h, "review_id": f"r{i}", "event_type": "e", "created_at": f"t{i}", "payload": {"i": i}})
        prev = h
    assert verify_chain(rows) is True


def test_tampered_payload_breaks_verification():
    h0 = row_hash("", review_id="r0", event_type="e", created_at="t0", payload={"i": 0})
    rows = [{"prev_hash": "", "row_hash": h0, "review_id": "r0", "event_type": "e", "created_at": "t0", "payload": {"i": 999}}]
    assert verify_chain(rows) is False


def test_inmemory_audit_records_and_verifies():
    from mlr_backend.audit.store import InMemoryAuditStore
    s = InMemoryAuditStore()
    s.record("r1", "review_created", {"doc": "a.pdf"})
    s.record("r1", "review_completed", {"status": "PASS"})
    evs = s.events("r1")
    assert [e["event_type"] for e in evs] == ["review_created", "review_completed"]
    assert s.verify("r1") is True
