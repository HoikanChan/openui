/*
 * Copyright (c) Huawei Technologies Co., Ltd. 2026-2026. All rights reserved.
 */

package com.huawei.cloudsop.genui.core.prompt.characterize;

import java.time.Instant;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Per-column accumulation state used while feature-scanning an object-array (table) during {@link
 * ShapeWalker}'s Pass B.
 *
 * <p>Tracks, across all observed rows: the set of {@link ScalarType}s seen, a capacity-bounded
 * distinct-string set (stops growing once it exceeds {@code enumMaxDistinct + 1}, at which point
 * the column degrades to free-text {@code string}), numeric min/max bounds, temporal min/max
 * bounds, occurrence/null/missing counts, and bounded nested container samples for full-dataset
 * insights.
 *
 * @since 2026
 */
final class ColumnAccumulator {
    private final int distinctCap;
    private final Set<String> distinctStrings = new HashSet<>();
    private final EnumSet<ScalarType> scalarTypesSeen = EnumSet.noneOf(ScalarType.class);
    private boolean distinctOverflowed;
    private long occurrences;
    private long nullCount;
    private long missingCount;
    private ColumnAccumulator childAccumulator;
    private ShapeNode childDeepShape;
    private long deepScanned;

    // Numeric range tracking
    private long numericCount;
    private double minNum = Double.POSITIVE_INFINITY;
    private double maxNum = Double.NEGATIVE_INFINITY;
    private Number minNumRaw;
    private Number maxNumRaw;

    // Temporal range tracking
    private long temporalCount;
    private TemporalKind temporalKind;
    private boolean temporalDisqualified;
    private Instant minInstant;
    private Instant maxInstant;
    private Object minTemporalRaw;
    private Object maxTemporalRaw;

    // Bounded nested containers for cross-row range aggregation
    private List<Object> nestedListElements;
    private List<Map<?, ?>> nestedObjectRows;

    ColumnAccumulator(int distinctCap) {
        this.distinctCap = distinctCap;
    }

    /**
     * Records a row where the key was present with a non-null string value.
     *
     * @param value the observed string value
     */
    void observePresent(String value) {
        occurrences++;
        if (!distinctOverflowed) {
            if (distinctStrings.size() >= distinctCap + 1 && !distinctStrings.contains(value)) {
                distinctOverflowed = true;
            } else {
                distinctStrings.add(value);
            }
        }
    }

    /**
     * Records a string value and optionally checks whether the column holds temporal strings.
     *
     * @param value the observed string value
     * @param checkTemporal {@code true} to inspect for temporal string formats
     */
    void observeStringForInsights(String value, boolean checkTemporal) {
        observePresent(value);
        scalarTypesSeen.add(ScalarType.STRING);
        if (!checkTemporal || temporalDisqualified) {
            return;
        }
        TemporalParser.ParsedTemporal parsed = TemporalParser.parseString(value);
        if (parsed == null) {
            temporalDisqualified = true;
            return;
        }
        recordTemporal(parsed);
    }

    /**
     * Records a numeric value, updating numeric bounds and optionally checking epoch timestamps.
     *
     * @param value the observed numeric value
     * @param allowEpoch {@code true} when this column is eligible for numeric epoch detection
     */
    void observeNumberValue(Number value, boolean allowEpoch) {
        observeScalarType(ScalarType.NUMBER);
        double d = value.doubleValue();
        if (Double.isFinite(d)) {
            if (numericCount == 0L || d < minNum) {
                minNum = d;
                minNumRaw = value;
            }
            if (numericCount == 0L || d > maxNum) {
                maxNum = d;
                maxNumRaw = value;
            }
            numericCount++;
        }
        if (!allowEpoch || temporalDisqualified) {
            return;
        }
        TemporalParser.ParsedTemporal parsed = TemporalParser.parseEpoch(value);
        if (parsed == null) {
            temporalDisqualified = true;
            return;
        }
        recordTemporal(parsed);
    }

    /**
     * Records a row where the key was present with a non-null, non-string scalar value.
     *
     * @param type the observed scalar type
     */
    void observeScalarType(ScalarType type) {
        occurrences++;
        scalarTypesSeen.add(type);
    }

    /** Records a row where the key was present but the value was {@code null}. */
    void observeNull() {
        occurrences++;
        nullCount++;
    }

    /** Records a row where the key was absent entirely. */
    void observeMissing() {
        missingCount++;
    }

    /**
     * Records the type seen for a non-string, non-null scalar without consuming the type set.
     *
     * @param type the observed scalar type
     */
    void observeType(ScalarType type) {
        scalarTypesSeen.add(type);
    }

    void collectNestedListElements(List<?> elements, int limit) {
        if (elements.isEmpty()) {
            return;
        }
        if (nestedListElements == null) {
            nestedListElements = new ArrayList<>();
        }
        int remaining = limit - nestedListElements.size();
        if (remaining <= 0) {
            return;
        }
        int take = Math.min(remaining, elements.size());
        for (int i = 0; i < take; i++) {
            nestedListElements.add(elements.get(i));
        }
    }

    void collectNestedObjectRow(Map<?, ?> row, int limit) {
        if (nestedObjectRows == null) {
            nestedObjectRows = new ArrayList<>();
        }
        if (nestedObjectRows.size() < limit) {
            nestedObjectRows.add(row);
        }
    }

    private void recordTemporal(TemporalParser.ParsedTemporal parsed) {
        if (temporalKind == null) {
            temporalKind = parsed.kind();
        } else if (temporalKind != parsed.kind()) {
            temporalDisqualified = true;
            return;
        }
        if (temporalCount == 0L || parsed.instant().isBefore(minInstant)) {
            minInstant = parsed.instant();
            minTemporalRaw = parsed.raw();
        }
        if (temporalCount == 0L || parsed.instant().isAfter(maxInstant)) {
            maxInstant = parsed.instant();
            maxTemporalRaw = parsed.raw();
        }
        temporalCount++;
    }

    long occurrences() {
        return occurrences;
    }

    long nullCount() {
        return nullCount;
    }

    long missingCount() {
        return missingCount;
    }

    long nonNullCount() {
        return occurrences - nullCount;
    }

    boolean distinctOverflowed() {
        return distinctOverflowed;
    }

    Set<String> distinctStrings() {
        return distinctStrings;
    }

    EnumSet<ScalarType> scalarTypesSeen() {
        return scalarTypesSeen;
    }

    boolean isValidTemporalColumn() {
        long nonNull = nonNullCount();
        return !temporalDisqualified
                && temporalKind != null
                && temporalCount > 0L
                && temporalCount == nonNull;
    }

    long temporalCount() {
        return temporalCount;
    }

    TemporalKind temporalKind() {
        return temporalKind;
    }

    Instant minInstant() {
        return minInstant;
    }

    Instant maxInstant() {
        return maxInstant;
    }

    Object minTemporalRaw() {
        return minTemporalRaw;
    }

    Object maxTemporalRaw() {
        return maxTemporalRaw;
    }

    long numericCount() {
        return numericCount;
    }

    boolean hasVaryingNumericRange() {
        return numericCount >= 2L && minNumRaw != null && maxNumRaw != null && minNum < maxNum;
    }

    Number minNumRaw() {
        return minNumRaw;
    }

    Number maxNumRaw() {
        return maxNumRaw;
    }

    List<Object> nestedListElements() {
        return nestedListElements;
    }

    List<Map<?, ?>> nestedObjectRows() {
        return nestedObjectRows;
    }

    /**
     * Lazily creates and returns the nested accumulator for an object/array column.
     *
     * @return the nested accumulator, created on first use
     */
    ColumnAccumulator childAccumulator() {
        if (childAccumulator == null) {
            childAccumulator = new ColumnAccumulator(distinctCap);
        }
        return childAccumulator;
    }

    ShapeNode childDeepShape() {
        return childDeepShape;
    }

    void setChildDeepShape(ShapeNode shape) {
        this.childDeepShape = shape;
    }

    long deepScanned() {
        return deepScanned;
    }

    void incrementDeepScanned() {
        deepScanned++;
    }
}
