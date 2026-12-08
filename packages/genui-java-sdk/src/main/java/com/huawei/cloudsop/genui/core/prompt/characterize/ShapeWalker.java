/*
 * Copyright (c) Huawei Technologies Co., Ltd. 2026-2026. All rights reserved.
 */

package com.huawei.cloudsop.genui.core.prompt.characterize;

import java.util.ArrayList;
import java.util.EnumSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;

/**
 * Single-pass, deterministic walker that reduces a host-data value into a small same-shape "sample"
 * tree plus an inferred {@link ShapeNode} schema tree, and optionally extracts full-dataset {@link
 * DataValueRange} insights in the same traversal.
 *
 * <p>The sample is always the first {@code sampleRows} elements of any array (never a random or
 * reordered subset), enum domains are sorted lexicographically so they are robust to upstream row
 * reordering, and {@link Map} key order is preserved. Given the same input and config, {@link
 * #walk} produces a byte-identical sample and a structurally-equal shape every time.
 *
 * @since 2026
 */
public final class ShapeWalker {
    private static final String ELLIPSIS = "…";
    private static final String ROOT_PATH = "data";
    private static final int TUPLE_SIZE = 2;

    private ShapeWalker() {}

    /**
     * Reduces one JSON value to a same-shape sample plus an inferred shape.
     *
     * <p>Side-effect free and deterministic: strings longer than {@code cfg.maxStringLen()} are
     * truncated with an ellipsis, arrays keep their leading {@code cfg.sampleRows()} elements, and
     * object key order is preserved. {@code depth} only tracks recursion depth and does not change
     * the result by itself.
     *
     * @param value the parsed JSON value to characterize; {@code null} yields a null shape
     * @param cfg the sampling and enum-inference configuration
     * @param depth the current recursion depth, normally {@code 0} at the root
     * @return the sample/shape pair for {@code value}
     */
    public static Characterized walk(Object value, CharacterizationConfig cfg, int depth) {
        WalkContext ctx =
                new WalkContext(
                        cfg,
                        true,
                        cfg.insightsEnabled(),
                        false,
                        new ArrayList<>(),
                        cfg.insightsMaxEntries());
        Characterized walked = walkNode(value, depth, ROOT_PATH, null, ctx);
        return new Characterized(walked.sample(), walked.shape(), ctx.ranges);
    }

    /**
     * Package-private traversal entry shared by {@link Characterizer} so large data builds sample +
     * shape + insights in one pass while small data skips sample truncation and shape output.
     *
     * @param value root value to traverse
     * @param cfg characterization and insights configuration
     * @param buildSampleAndShape {@code true} to downsample and build {@link ShapeNode}
     * @param collectInsights {@code true} to extract full-dataset {@link DataValueRange} entries
     * @param includeEnumsInInsights {@code true} to include enum columns in insights (typically
     *     when no TS {@code shapeSidecar} will be rendered)
     * @return characterized result with optional sample/shape and extracted value ranges
     */
    static Characterized walkWithOptions(
            Object value,
            CharacterizationConfig cfg,
            boolean buildSampleAndShape,
            boolean collectInsights,
            boolean includeEnumsInInsights) {
        WalkContext ctx =
                new WalkContext(
                        cfg,
                        buildSampleAndShape,
                        collectInsights,
                        includeEnumsInInsights,
                        new ArrayList<>(),
                        cfg.insightsMaxEntries());
        Characterized walked = walkNode(value, 0, ROOT_PATH, null, ctx);
        Object finalSample = buildSampleAndShape ? walked.sample() : value;
        ShapeNode finalShape = buildSampleAndShape ? walked.shape() : null;
        return new Characterized(finalSample, finalShape, ctx.ranges);
    }

    private static Characterized walkNode(
            Object value, int depth, String path, String fieldName, WalkContext ctx) {
        if (value == null) {
            return new Characterized(null, new ScalarShape(ScalarType.NULL));
        }
        if (value instanceof String s) {
            return walkString(s, ctx);
        }
        if (isJsonNumber(value)) {
            return new Characterized(value, new ScalarShape(ScalarType.NUMBER));
        }
        if (value instanceof Boolean) {
            return new Characterized(value, new ScalarShape(ScalarType.BOOLEAN));
        }
        if (value instanceof Map<?, ?> map) {
            return walkObject(map, depth, path, ctx);
        }
        if (value instanceof List<?> list) {
            return walkArray(list, depth, path, fieldName, ctx);
        }
        return new Characterized(value, new ScalarShape(ScalarType.UNKNOWN));
    }

    private static Characterized walkString(String s, WalkContext ctx) {
        if (!ctx.buildSampleAndShape) {
            return new Characterized(s, null);
        }
        String sample =
                s.length() > ctx.cfg.maxStringLen()
                        ? s.substring(0, ctx.cfg.maxStringLen()) + ELLIPSIS
                        : s;
        return new Characterized(sample, new ScalarShape(ScalarType.STRING));
    }

    private static Characterized walkObject(
            Map<?, ?> map, int depth, String path, WalkContext ctx) {
        LinkedHashMap<String, Object> sample =
                ctx.buildSampleAndShape ? new LinkedHashMap<>() : null;
        LinkedHashMap<String, FieldShape> fields =
                ctx.buildSampleAndShape ? new LinkedHashMap<>() : null;
        for (Map.Entry<?, ?> entry : map.entrySet()) {
            String key = String.valueOf(entry.getKey());
            Object childVal = entry.getValue();
            String childPath = appendFieldPath(path, key);
            if (ctx.collectInsights) {
                maybeRecordScalarTime(childPath, key, childVal, ctx);
            }
            Characterized child = walkNode(childVal, depth + 1, childPath, key, ctx);
            if (ctx.buildSampleAndShape) {
                sample.put(key, child.sample());
                fields.put(key, new FieldShape(child.shape(), false, false));
            }
        }
        return new Characterized(sample, ctx.buildSampleAndShape ? new ObjectShape(fields) : null);
    }

    private static void maybeRecordScalarTime(
            String childPath, String key, Object value, WalkContext ctx) {
        if (ctx.isFull() || value == null) {
            return;
        }
        TemporalParser.ParsedTemporal parsed = null;
        if (value instanceof Number num && TemporalParser.isTimeFieldName(key)) {
            parsed = TemporalParser.parseEpoch(num);
        } else if (value instanceof String s) {
            parsed = TemporalParser.parseString(s);
        }
        if (parsed != null) {
            ctx.addRange(
                    new DataValueRange.TimeRange(
                            childPath,
                            1L,
                            parsed.raw(),
                            parsed.raw(),
                            parsed.instant(),
                            parsed.instant(),
                            parsed.kind(),
                            true));
        }
    }

    private static Characterized walkArray(
            List<?> list, int depth, String path, String fieldName, WalkContext ctx) {
        int n = list.size();
        List<Object> sample = null;
        if (ctx.buildSampleAndShape) {
            int k = Math.min(ctx.cfg.sampleRows(), n);
            sample = new ArrayList<>(k);
            // Pass A: sample, first K elements only (insights disabled to avoid duplicate entries).
            WalkContext sampleOnly = ctx.sampleOnly();
            for (int i = 0; i < k; i++) {
                sample.add(walkNode(list.get(i), depth + 1, path, fieldName, sampleOnly).sample());
            }
        }

        // Pass B: feature scan over all n elements for schema and full-dataset value ranges.
        ShapeNode elementShape = scanElementShape(list, depth, path, fieldName, ctx);
        if (!ctx.buildSampleAndShape) {
            return new Characterized(list, null);
        }
        boolean truncated = n > ctx.cfg.sampleRows();
        return new Characterized(sample, new ArrayShape(elementShape, n, truncated));
    }

    private static ShapeNode scanElementShape(
            List<?> list, int depth, String path, String fieldName, WalkContext ctx) {
        if (list.isEmpty()) {
            return new ScalarShape(ScalarType.UNKNOWN);
        }

        Object first = list.get(0);
        if (first instanceof Map) {
            return scanObjectArray(list, depth, path + "[]", ctx);
        }
        if (isJsonNumber(first)) {
            return scanNumberArray(list, path, fieldName, ctx);
        }
        if (first instanceof String) {
            return scanStringArray(list, path, ctx);
        }
        if (first instanceof List<?> firstSub && firstSub.size() == TUPLE_SIZE) {
            if (ctx.collectInsights) {
                scanTupleArrayInsights(list, path, ctx);
            }
            return ctx.buildSampleAndShape
                    ? walkNode(first, depth + 1, path, fieldName, ctx.sampleOnly()).shape()
                    : null;
        }
        // Heterogeneous / nested array element: schema does not go deeper.
        return ctx.buildSampleAndShape
                ? walkNode(first, depth + 1, path, fieldName, ctx.sampleOnly()).shape()
                : null;
    }

    private static ShapeNode scanNumberArray(
            List<?> list, String path, String fieldName, WalkContext ctx) {
        boolean allowEpoch = ctx.collectInsights && TemporalParser.isTimeFieldName(fieldName);
        ColumnAccumulator acc = new ColumnAccumulator(ctx.cfg.enumMaxDistinct());
        for (Object element : list) {
            if (!isJsonNumber(element)) {
                return new ScalarShape(ScalarType.UNKNOWN);
            }
            acc.observeNumberValue((Number) element, allowEpoch);
        }
        if (ctx.collectInsights) {
            emitScalarArrayRange(path + "[]", fieldName, acc, ctx);
        }
        return new ScalarShape(ScalarType.NUMBER);
    }

    private static ShapeNode scanStringArray(List<?> list, String path, WalkContext ctx) {
        ColumnAccumulator acc = new ColumnAccumulator(ctx.cfg.enumMaxDistinct());
        long total = 0L;
        for (Object element : list) {
            if (!(element instanceof String s)) {
                return new ScalarShape(ScalarType.UNKNOWN);
            }
            acc.observeStringForInsights(s, ctx.collectInsights);
            total++;
        }
        ShapeNode shape = finalizeStringShape(acc, total, ctx.cfg);
        if (ctx.collectInsights) {
            if (acc.isValidTemporalColumn()) {
                emitTimeRange(path + "[]", acc, ctx);
            } else if (ctx.includeEnumsInInsights && shape instanceof EnumShape enumShape) {
                emitEnumRange(path + "[]", acc.nonNullCount(), enumShape.domain(), ctx);
            }
        }
        return shape;
    }

    private static void scanTupleArrayInsights(List<?> list, String path, WalkContext ctx) {
        if (ctx.isFull()) {
            return;
        }
        ColumnAccumulator firstCol = new ColumnAccumulator(ctx.cfg.enumMaxDistinct());
        ColumnAccumulator secondCol = new ColumnAccumulator(ctx.cfg.enumMaxDistinct());
        for (Object element : list) {
            if (!(element instanceof List<?> pair) || pair.size() != TUPLE_SIZE) {
                return;
            }
            observeTupleSlot(firstCol, pair.get(0), true);
            observeTupleSlot(secondCol, pair.get(1), false);
        }
        emitTupleSlotRange(path + "[][0]", firstCol, ctx);
        emitTupleSlotRange(path + "[][1]", secondCol, ctx);
    }

    private static void observeTupleSlot(
            ColumnAccumulator acc, Object value, boolean allowNamelessEpoch) {
        if (value == null) {
            acc.observeNull();
        } else if (isJsonNumber(value)) {
            acc.observeNumberValue((Number) value, allowNamelessEpoch);
        } else if (value instanceof String s) {
            acc.observeStringForInsights(s, true);
        } else {
            acc.observeScalarType(ScalarType.UNKNOWN);
        }
    }

    private static void emitTupleSlotRange(
            String slotPath, ColumnAccumulator acc, WalkContext ctx) {
        if (ctx.isFull()) {
            return;
        }
        if (acc.isValidTemporalColumn()) {
            emitTimeRange(slotPath, acc, ctx);
            return;
        }
        EnumSet<ScalarType> types = acc.scalarTypesSeen();
        if (types.size() == 1
                && types.contains(ScalarType.NUMBER)
                && acc.hasVaryingNumericRange()) {
            ctx.addRange(
                    new DataValueRange.NumericRange(
                            slotPath, acc.numericCount(), acc.minNumRaw(), acc.maxNumRaw()));
        } else if (ctx.includeEnumsInInsights
                && types.size() == 1
                && types.contains(ScalarType.STRING)) {
            ShapeNode strShape = finalizeStringShape(acc, acc.nonNullCount(), ctx.cfg);
            if (strShape instanceof EnumShape enumShape) {
                emitEnumRange(slotPath, acc.nonNullCount(), enumShape.domain(), ctx);
            }
        }
    }

    private static ShapeNode scanObjectArray(
            List<?> list, int depth, String rowPathPrefix, WalkContext ctx) {
        LinkedHashMap<String, ColumnAccumulator> columns = new LinkedHashMap<>();
        long n = 0L;

        for (Object rawRow : list) {
            n++;
            if (!(rawRow instanceof Map<?, ?> row)) {
                return new ScalarShape(ScalarType.UNKNOWN);
            }
            long rowsSeenBeforeThis = n - 1L;
            for (Map.Entry<?, ?> entry : row.entrySet()) {
                String key = String.valueOf(entry.getKey());
                columns.computeIfAbsent(
                        key,
                        k -> createBackfilledColumn(ctx.cfg.enumMaxDistinct(), rowsSeenBeforeThis));
            }
            for (Map.Entry<String, ColumnAccumulator> columnEntry : columns.entrySet()) {
                String key = columnEntry.getKey();
                ColumnAccumulator accumulator = columnEntry.getValue();
                if (!row.containsKey(key)) {
                    accumulator.observeMissing();
                    continue;
                }
                observeColumnValue(
                        accumulator, key, row.get(key), depth, n <= ctx.cfg.deepScanLimit(), ctx);
            }
        }

        LinkedHashMap<String, FieldShape> fields =
                ctx.buildSampleAndShape ? new LinkedHashMap<>() : null;
        for (Map.Entry<String, ColumnAccumulator> entry : columns.entrySet()) {
            String key = entry.getKey();
            ColumnAccumulator acc = entry.getValue();
            FieldShape fieldShape = finalizeColumn(acc, n, ctx.cfg);
            if (ctx.buildSampleAndShape) {
                fields.put(key, fieldShape);
            }
            if (ctx.collectInsights) {
                emitColumnInsights(
                        appendFieldPath(rowPathPrefix, key), key, acc, fieldShape, depth, ctx);
            }
        }
        return ctx.buildSampleAndShape ? new ObjectShape(fields) : null;
    }

    private static ColumnAccumulator createBackfilledColumn(int distinctCap, long missingRows) {
        ColumnAccumulator accumulator = new ColumnAccumulator(distinctCap);
        for (long i = 0L; i < missingRows; i++) {
            accumulator.observeMissing();
        }
        return accumulator;
    }

    private static void observeColumnValue(
            ColumnAccumulator accumulator,
            String key,
            Object value,
            int depth,
            boolean withinDeepScanLimit,
            WalkContext ctx) {
        if (value == null) {
            accumulator.observeNull();
            return;
        }
        if (value instanceof String s) {
            accumulator.observeStringForInsights(s, ctx.collectInsights);
            return;
        }
        if (isJsonNumber(value)) {
            boolean allowEpoch = ctx.collectInsights && TemporalParser.isTimeFieldName(key);
            accumulator.observeNumberValue((Number) value, allowEpoch);
            return;
        }
        if (value instanceof Boolean) {
            accumulator.observeScalarType(ScalarType.BOOLEAN);
            return;
        }
        if (value instanceof Map<?, ?> subMap) {
            observeNestedContainer(accumulator, subMap, depth, withinDeepScanLimit, ctx);
            if (ctx.collectInsights) {
                accumulator.collectNestedObjectRow(subMap, ctx.cfg.deepScanLimit());
            }
            return;
        }
        if (value instanceof List<?> subList) {
            observeNestedContainer(accumulator, subList, depth, withinDeepScanLimit, ctx);
            if (ctx.collectInsights) {
                accumulator.collectNestedListElements(subList, ctx.cfg.deepScanLimit());
            }
            return;
        }
        accumulator.observeScalarType(ScalarType.UNKNOWN);
    }

    private static void observeNestedContainer(
            ColumnAccumulator accumulator,
            Object container,
            int depth,
            boolean withinDeepScanLimit,
            WalkContext ctx) {
        accumulator.observeScalarType(ScalarType.UNKNOWN);
        if (ctx.buildSampleAndShape
                && withinDeepScanLimit
                && accumulator.deepScanned() < ctx.cfg.deepScanLimit()) {
            accumulator.incrementDeepScanned();
            ShapeNode deepShape =
                    walkNode(container, depth + 1, ROOT_PATH, null, ctx.sampleOnly()).shape();
            accumulator.setChildDeepShape(deepShape);
        }
    }

    private static void emitColumnInsights(
            String colPath,
            String key,
            ColumnAccumulator acc,
            FieldShape fieldShape,
            int depth,
            WalkContext ctx) {
        if (ctx.isFull()) {
            return;
        }
        if (acc.isValidTemporalColumn()) {
            emitTimeRange(colPath, acc, ctx);
            return;
        }
        EnumSet<ScalarType> types = acc.scalarTypesSeen();
        if (types.size() == 1 && types.contains(ScalarType.NUMBER)) {
            if (!TemporalParser.isIdFieldName(key) && acc.hasVaryingNumericRange()) {
                ctx.addRange(
                        new DataValueRange.NumericRange(
                                colPath, acc.numericCount(), acc.minNumRaw(), acc.maxNumRaw()));
            }
            return;
        }
        if (ctx.includeEnumsInInsights
                && types.size() == 1
                && types.contains(ScalarType.STRING)
                && fieldShape.node() instanceof EnumShape enumShape) {
            emitEnumRange(colPath, acc.nonNullCount(), enumShape.domain(), ctx);
            return;
        }
        if (acc.nestedListElements() != null && !acc.nestedListElements().isEmpty()) {
            scanElementShape(acc.nestedListElements(), depth + 1, colPath, key, ctx.insightsOnly());
        } else if (acc.nestedObjectRows() != null && !acc.nestedObjectRows().isEmpty()) {
            scanObjectArray(acc.nestedObjectRows(), depth + 1, colPath, ctx.insightsOnly());
        }
    }

    private static void emitScalarArrayRange(
            String path, String fieldName, ColumnAccumulator acc, WalkContext ctx) {
        if (ctx.isFull()) {
            return;
        }
        if (acc.isValidTemporalColumn()) {
            emitTimeRange(path, acc, ctx);
            return;
        }
        if (!TemporalParser.isIdFieldName(fieldName) && acc.hasVaryingNumericRange()) {
            ctx.addRange(
                    new DataValueRange.NumericRange(
                            path, acc.numericCount(), acc.minNumRaw(), acc.maxNumRaw()));
        }
    }

    private static void emitTimeRange(String path, ColumnAccumulator acc, WalkContext ctx) {
        ctx.addRange(
                new DataValueRange.TimeRange(
                        path,
                        acc.temporalCount(),
                        acc.minTemporalRaw(),
                        acc.maxTemporalRaw(),
                        acc.minInstant(),
                        acc.maxInstant(),
                        acc.temporalKind(),
                        false));
    }

    private static void emitEnumRange(
            String path, long count, List<String> domain, WalkContext ctx) {
        if (count < 2L || domain.size() < 2 || domain.size() > ctx.cfg.insightsMaxEnumValues()) {
            return;
        }
        ctx.addRange(new DataValueRange.EnumRange(path, count, domain));
    }

    private static FieldShape finalizeColumn(
            ColumnAccumulator accumulator, long n, CharacterizationConfig cfg) {
        boolean nullable = accumulator.nullCount() > 0;
        boolean optional = accumulator.occurrences() < n;

        EnumSet<ScalarType> types = accumulator.scalarTypesSeen();
        ShapeNode node;
        if (types.isEmpty()) {
            node = new ScalarShape(ScalarType.NULL);
        } else if (types.size() == 1 && types.contains(ScalarType.STRING)) {
            node = finalizeStringShape(accumulator, accumulator.nonNullCount(), cfg);
        } else if (types.size() == 1
                && types.contains(ScalarType.UNKNOWN)
                && accumulator.childDeepShape() != null) {
            node = accumulator.childDeepShape();
        } else if (types.size() == 1) {
            node = new ScalarShape(types.iterator().next());
        } else {
            node = new ScalarShape(ScalarType.UNKNOWN);
        }

        return new FieldShape(node, optional, nullable);
    }

    private static ShapeNode finalizeStringShape(
            ColumnAccumulator accumulator, long total, CharacterizationConfig cfg) {
        if (!accumulator.distinctOverflowed()) {
            long distinct = accumulator.distinctStrings().size();
            double ratio = total == 0L ? 0.0 : distinct / (double) total;
            if (distinct <= cfg.enumMaxDistinct() && ratio <= cfg.enumMaxRatio()) {
                return new EnumShape(new ArrayList<>(new TreeSet<>(accumulator.distinctStrings())));
            }
        }
        return new ScalarShape(ScalarType.STRING);
    }

    private static boolean isJsonNumber(Object value) {
        return value instanceof Number;
    }

    private static String appendFieldPath(String basePath, String key) {
        if (isSimpleIdentifier(key)) {
            return basePath + "." + key;
        }
        return basePath + "[\"" + key.replace("\\", "\\\\").replace("\"", "\\\"") + "\"]";
    }

    private static boolean isSimpleIdentifier(String key) {
        if (key == null || key.isEmpty() || !isIdentifierStart(key.charAt(0))) {
            return false;
        }
        for (int i = 1; i < key.length(); i++) {
            if (!isIdentifierPart(key.charAt(i))) {
                return false;
            }
        }
        return true;
    }

    private static boolean isIdentifierStart(char c) {
        return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$';
    }

    private static boolean isIdentifierPart(char c) {
        return isIdentifierStart(c) || (c >= '0' && c <= '9');
    }

    private record WalkContext(
            CharacterizationConfig cfg,
            boolean buildSampleAndShape,
            boolean collectInsights,
            boolean includeEnumsInInsights,
            List<DataValueRange> ranges,
            int maxEntries) {
        boolean isFull() {
            return ranges.size() >= maxEntries;
        }

        void addRange(DataValueRange range) {
            if (ranges.size() < maxEntries) {
                ranges.add(range);
            }
        }

        WalkContext sampleOnly() {
            return new WalkContext(cfg, true, false, false, ranges, maxEntries);
        }

        WalkContext insightsOnly() {
            return new WalkContext(
                    cfg, false, collectInsights, includeEnumsInInsights, ranges, maxEntries);
        }
    }
}
