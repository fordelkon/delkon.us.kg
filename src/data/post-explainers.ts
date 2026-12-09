import type { SceneId } from "../components/blog/explainer/scenes/index.ts";

const figures = new Map<string, SceneId>([
	["algorithm/construct-binary-tree-from-preorder-and-inorder-traversal", "traversal-root-span"],
	["algorithm/container-with-most-water", "container-short-wall"],
	["algorithm/course-schedule", "course-schedule"],
	["algorithm/decode-string", "decode-string"],
	["algorithm/find-median-from-data-stream", "dual-heap-median"],
	["algorithm/find-the-duplicate-number", "duplicate-index-cycle"],
	["algorithm/largest-rectangle-in-histogram", "monotonic-stack-window"],
	["algorithm/linked-list-cycle-ii", "linked-list-cycle-ii"],
	["algorithm/linked-list-intersection", "linked-list-intersection"],
	["algorithm/median-of-two-sorted-arrays", "binary-search-cut"],
	["algorithm/number-of-islands", "number-of-islands"],
	["algorithm/palindrome-linked-list", "palindrome-linked-list"],
	["algorithm/partition-equal-subset-sum", "subset-update-order"],
	["algorithm/reverse-nodes-in-k-group", "reverse-nodes-in-k-group"],
	["algorithm/rotting-oranges", "multi-source-bfs"],
	["algorithm/search-a-2d-matrix-ii", "saddle-search"],
	["algorithm/sliding-window-maximum", "window-dominance"],
	["algorithm/sort-colors", "three-way-partition"],
	["algorithm/sort-list", "sort-list"],
	["algorithm/trapping-rain-water", "trapping-water-pointers"],
	["algorithm/valid-parentheses", "valid-parentheses"],
	["api-engineering/contracts-schema-openapi", "api-conditional-write"],
	["api-engineering/pagination-filtering-batch-queries", "api-pagination-boundary"],
	["api-engineering/reliability-idempotency-rate-limiting", "api-idempotent-retry"],
	["api-engineering/rpc-grpc-protobuf-http2-contracts", "api-grpc-stream-status"],
	["caching-systems/cache-database-consistency-patterns", "cache-stale-refill"],
	[
		"caching-systems/caching-observability-benchmarking-troubleshooting",
		"cache-coordinated-omission",
	],
	["caching-systems/caching-taxonomy-access-patterns", "cache-tier-interference"],
	["caching-systems/distributed-caching-sharding-ha", "cache-slot-migration"],
	["concurrency/message-passing-workers-backpressure", "worker-pool"],
	["concurrency/parallelism-execution-units", "scheduling"],
	["database-internals/indexes-btree-lsm-concurrency", "blink-right-link"],
	["database-internals/mvcc-snapshot-isolation-ssi", "mvcc-order-snapshot"],
	["database-internals/storage-pages-tuples-heap-files", "heap-slot-compaction"],
	["database-internals/wal-aries-crash-recovery", "aries-clr-restart"],
	["networking/layered-architecture-packet-journey", "packet-journey"],
	["networking/transport-tcp-udp-socket-quic", "cumulative-ack-gap"],
	["understanding-recursion", "recursion-stack"],
]);

export function getPostExplainer(postId: string): SceneId | undefined {
	return figures.get(postId);
}
