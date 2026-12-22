import { describe, it } from "node:test";
import assert from "node:assert/strict";

describe("Distribution Document List Pagination Logic", () => {
  // Mock dataset of 24 documents mirroring the user's scenario
  const mockDocs = Array.from({ length: 24 }, (_, i) => ({
    id: 100 + i,
    document_number: `DOC-${2026}-00${i + 1}`,
    title: `Document ${i + 1}`,
    distribution_status: i % 3 === 0 ? "sent" : (i % 3 === 1 ? "not_sent" : "failed") as "sent" | "not_sent" | "failed",
  }));

  function computePagination(docs: typeof mockDocs, page: number, pageSize: number) {
    const totalItems = docs.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const pageSafe = Math.max(1, Math.min(page, totalPages));
    const pagedDocs = docs.slice((pageSafe - 1) * pageSize, pageSafe * pageSize);
    return { totalItems, totalPages, pageSafe, pagedDocs };
  }

  function resolveSelected(
    selectedId: number | null,
    pagedDocs: typeof mockDocs,
    allDocs: typeof mockDocs,
  ) {
    if (selectedId) {
      const fromCurrent = pagedDocs.find((d) => d.id === selectedId);
      if (fromCurrent) return fromCurrent;
      const fromAll = allDocs.find((d) => d.id === selectedId);
      if (fromAll) return fromAll;
    }
    return pagedDocs[0] ?? allDocs[0] ?? null;
  }

  function handlePageChange(
    newPage: number,
    currentSelectedId: number | null,
    docs: typeof mockDocs,
    pageSize: number,
    totalPages: number,
  ) {
    const safePage = Math.max(1, Math.min(newPage, totalPages));
    const targetSlice = docs.slice((safePage - 1) * pageSize, safePage * pageSize);
    const isAlreadyOnPage = currentSelectedId && targetSlice.some((d) => d.id === currentSelectedId);
    let nextSelectedId = currentSelectedId;
    if (!isAlreadyOnPage && targetSlice.length > 0) {
      nextSelectedId = targetSlice[0].id;
    }
    return { safePage, nextSelectedId };
  }

  function handlePageSizeChange(
    newSize: number,
    currentSelectedId: number | null,
    docs: typeof mockDocs,
    allowedSizes = [10, 25, 50, 100],
  ) {
    const safeSize = allowedSizes.includes(newSize) ? newSize : allowedSizes[0];
    const firstPageDocs = docs.slice(0, safeSize);
    const isAlreadyOnPage = currentSelectedId && firstPageDocs.some((d) => d.id === currentSelectedId);
    let nextSelectedId = currentSelectedId;
    if (!isAlreadyOnPage && firstPageDocs.length > 0) {
      nextSelectedId = firstPageDocs[0].id;
    }
    return { safeSize, safePage: 1, nextSelectedId };
  }

  it("Scenario 1: Initial load on page 1 with pageSize 10", () => {
    const state = computePagination(mockDocs, 1, 10);
    assert.equal(state.totalItems, 24);
    assert.equal(state.totalPages, 3);
    assert.equal(state.pageSafe, 1);
    assert.equal(state.pagedDocs.length, 10);
    assert.equal(state.pagedDocs[0].id, 100);

    const selected = resolveSelected(null, state.pagedDocs, mockDocs);
    assert.equal(selected?.id, 100);
  });

  it("Scenario 2: Navigate to Page 2 updates page and auto-selects first document on page 2", () => {
    const totalPages = Math.ceil(mockDocs.length / 10);
    const nav = handlePageChange(2, 100, mockDocs, 10, totalPages);
    assert.equal(nav.safePage, 2);
    assert.equal(nav.nextSelectedId, 110); // Index 10 -> ID 110

    const state = computePagination(mockDocs, nav.safePage, 10);
    assert.equal(state.pageSafe, 2);
    assert.equal(state.pagedDocs.length, 10);
    assert.equal(state.pagedDocs[0].id, 110);
    assert.equal(state.pagedDocs[9].id, 119);

    const selected = resolveSelected(nav.nextSelectedId, state.pagedDocs, mockDocs);
    assert.equal(selected?.id, 110);
  });

  it("Scenario 3: Navigate to Page 3 (last page with partial items) and verify Next is disabled", () => {
    const totalPages = Math.ceil(mockDocs.length / 10);
    const nav = handlePageChange(3, 110, mockDocs, 10, totalPages);
    assert.equal(nav.safePage, 3);
    assert.equal(nav.nextSelectedId, 120); // Index 20 -> ID 120

    const state = computePagination(mockDocs, nav.safePage, 10);
    assert.equal(state.pageSafe, 3);
    assert.equal(state.pagedDocs.length, 4); // 24 - 20 = 4 items
    assert.equal(state.pagedDocs[0].id, 120);
    assert.equal(state.pagedDocs[3].id, 123);

    // Boundary check: cannot go beyond totalPages
    const overNav = handlePageChange(4, 120, mockDocs, 10, totalPages);
    assert.equal(overNav.safePage, 3);
  });

  it("Scenario 4: Navigate with Previous button from Page 3 back to Page 2", () => {
    const totalPages = Math.ceil(mockDocs.length / 10);
    const nav = handlePageChange(2, 120, mockDocs, 10, totalPages);
    assert.equal(nav.safePage, 2);
    assert.equal(nav.nextSelectedId, 110);

    const state = computePagination(mockDocs, nav.safePage, 10);
    assert.equal(state.pageSafe, 2);
    assert.equal(state.pagedDocs[0].id, 110);
  });

  it("Scenario 5: Select a specific document within current page preserves that selection", () => {
    const state = computePagination(mockDocs, 2, 10);
    // User clicks document at index 15 (ID 115)
    const selected = resolveSelected(115, state.pagedDocs, mockDocs);
    assert.equal(selected?.id, 115);

    // Calling handlePageChange to same page 2 preserves selected doc 115
    const samePageNav = handlePageChange(2, 115, mockDocs, 10, state.totalPages);
    assert.equal(samePageNav.safePage, 2);
    assert.equal(samePageNav.nextSelectedId, 115);
  });

  it("Scenario 6: Page size selector expansion (10 -> 25) keeps selection if still on page 1", () => {
    // Current selection is doc 115 (index 15)
    const result = handlePageSizeChange(25, 115, mockDocs);
    assert.equal(result.safeSize, 25);
    assert.equal(result.safePage, 1);
    // Because index 15 is < 25, doc 115 is still on page 1 and remains selected!
    assert.equal(result.nextSelectedId, 115);

    const state = computePagination(mockDocs, result.safePage, result.safeSize);
    assert.equal(state.totalPages, 1);
    assert.equal(state.pagedDocs.length, 24);
  });

  it("Scenario 7: Page size selector reduction (25 -> 10) selects page 1 first item if previously selected doc is not on page 1", () => {
    // Current selection is doc 115 (index 15)
    const result = handlePageSizeChange(10, 115, mockDocs);
    assert.equal(result.safeSize, 10);
    assert.equal(result.safePage, 1);
    // Because index 15 is >= 10, doc 115 is NOT on page 1 with pageSize 10.
    // It cleanly falls back to page 1's first doc (ID 100)!
    assert.equal(result.nextSelectedId, 100);

    const state = computePagination(mockDocs, result.safePage, result.safeSize);
    assert.equal(state.pageSafe, 1);
    assert.equal(state.pagedDocs[0].id, 100);
  });

  it("Scenario 8: Deep link resolution to correct page", () => {
    // User visits with ?documentId=118 (index 18)
    const targetDocId = 118;
    const idx = mockDocs.findIndex((d) => d.id === targetDocId);
    assert.equal(idx, 18);

    const pageSize = 10;
    const needPage = Math.floor(idx / pageSize) + 1;
    assert.equal(needPage, 2);

    const state = computePagination(mockDocs, needPage, pageSize);
    assert.equal(state.pageSafe, 2);
    const selected = resolveSelected(targetDocId, state.pagedDocs, mockDocs);
    assert.equal(selected?.id, 118);
  });

  it("Scenario 9: Clamping pageSafe when page exceeds totalPages (e.g. after search or filter)", () => {
    // Suppose user was on page 3, then filtered documents to only 5 items
    const filteredDocs = mockDocs.slice(0, 5);
    const state = computePagination(filteredDocs, 3, 10);
    assert.equal(state.totalItems, 5);
    assert.equal(state.totalPages, 1);
    assert.equal(state.pageSafe, 1); // Clamped to 1
    assert.equal(state.pagedDocs.length, 5);
  });
});
