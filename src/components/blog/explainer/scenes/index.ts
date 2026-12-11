import { scene as apiConditionalWrite } from "./api-conditional-write.ts";
import { scene as apiGrpcStreamStatus } from "./api-grpc-stream-status.ts";
import { scene as apiIdempotentRetry } from "./api-idempotent-retry.ts";
import { scene as apiPaginationBoundary } from "./api-pagination-boundary.ts";
import { scene as ariesClrRestart } from "./aries-clr-restart.ts";
import { scene as binarySearchCut } from "./binary-search-cut.ts";
import { scene as blinkRightLink } from "./blink-right-link.ts";
import { scene as cacheCoordinatedOmission } from "./cache-coordinated-omission.ts";
import { scene as cacheSlotMigration } from "./cache-slot-migration.ts";
import { scene as cacheStaleRefill } from "./cache-stale-refill.ts";
import { scene as cacheTierInterference } from "./cache-tier-interference.ts";
import { scene as containerShortWall } from "./container-short-wall.ts";
import { scene as courseSchedule } from "./course-schedule.ts";
import { scene as cumulativeAckGap } from "./cumulative-ack-gap.ts";
import { scene as decodeString } from "./decode-string.ts";
import { scene as dualHeapMedian } from "./dual-heap-median.ts";
import { scene as duplicateIndexCycle } from "./duplicate-index-cycle.ts";
import { scene as heapSlotCompaction } from "./heap-slot-compaction.ts";
import { scene as linkedListCycleIi } from "./linked-list-cycle-ii.ts";
import { scene as linkedListIntersection } from "./linked-list-intersection.ts";
import { scene as lowerBound } from "./lower-bound.ts";
import { scene as monotonicStackWindow } from "./monotonic-stack-window.ts";
import { scene as multiSourceBfs } from "./multi-source-bfs.ts";
import { scene as mvccOrderSnapshot } from "./mvcc-order-snapshot.ts";
import { scene as numberOfIslands } from "./number-of-islands.ts";
import { scene as packetJourney } from "./packet-journey.ts";
import { scene as palindromeLinkedList } from "./palindrome-linked-list.ts";
import { scene as recursionStack } from "./recursion-stack.ts";
import { scene as reverseNodesInKGroup } from "./reverse-nodes-in-k-group.ts";
import { scene as rotatedArraySearch } from "./rotated-array-search.ts";
import { scene as saddleSearch } from "./saddle-search.ts";
import { scene as scheduling } from "./scheduling.ts";
import { scene as sortList } from "./sort-list.ts";
import { scene as subsetUpdateOrder } from "./subset-update-order.ts";
import { scene as threeWayPartition } from "./three-way-partition.ts";
import { scene as topKElements } from "./top-k-elements.ts";
import { scene as trappingWaterPointers } from "./trapping-water-pointers.ts";
import { scene as traversalRootSpan } from "./traversal-root-span.ts";
import { DIAGRAM_HEIGHT, DIAGRAM_WIDTH, NODE_HEIGHT, type Scene } from "./types.ts";
import { scene as validParentheses } from "./valid-parentheses.ts";
import { scene as windowDominance } from "./window-dominance.ts";
import { scene as workerPool } from "./worker-pool.ts";

const scenes = {
	"api-conditional-write": apiConditionalWrite,
	"api-grpc-stream-status": apiGrpcStreamStatus,
	"api-idempotent-retry": apiIdempotentRetry,
	"api-pagination-boundary": apiPaginationBoundary,
	"aries-clr-restart": ariesClrRestart,
	"binary-search-cut": binarySearchCut,
	"blink-right-link": blinkRightLink,
	"cache-coordinated-omission": cacheCoordinatedOmission,
	"cache-slot-migration": cacheSlotMigration,
	"cache-stale-refill": cacheStaleRefill,
	"cache-tier-interference": cacheTierInterference,
	"container-short-wall": containerShortWall,
	"course-schedule": courseSchedule,
	"cumulative-ack-gap": cumulativeAckGap,
	"decode-string": decodeString,
	"dual-heap-median": dualHeapMedian,
	"duplicate-index-cycle": duplicateIndexCycle,
	"heap-slot-compaction": heapSlotCompaction,
	"linked-list-cycle-ii": linkedListCycleIi,
	"linked-list-intersection": linkedListIntersection,
	"lower-bound": lowerBound,
	"monotonic-stack-window": monotonicStackWindow,
	"multi-source-bfs": multiSourceBfs,
	"mvcc-order-snapshot": mvccOrderSnapshot,
	"number-of-islands": numberOfIslands,
	"packet-journey": packetJourney,
	"palindrome-linked-list": palindromeLinkedList,
	"recursion-stack": recursionStack,
	"reverse-nodes-in-k-group": reverseNodesInKGroup,
	"rotated-array-search": rotatedArraySearch,
	"saddle-search": saddleSearch,
	scheduling,
	"sort-list": sortList,
	"subset-update-order": subsetUpdateOrder,
	"three-way-partition": threeWayPartition,
	"top-k-elements": topKElements,
	"trapping-water-pointers": trappingWaterPointers,
	"traversal-root-span": traversalRootSpan,
	"valid-parentheses": validParentheses,
	"window-dominance": windowDominance,
	"worker-pool": workerPool,
};

export type SceneId = keyof typeof scenes;

function validateScene(scene: Scene, id: string) {
	const options = scene.control?.options;

	if (
		options &&
		(options.length < 2 ||
			new Set(options).size !== options.length ||
			scene.frames.length % options.length !== 0)
	) {
		throw new Error(`Invalid control options: ${id}`);
	}

	if (!scene.frames.length) throw new Error(`Empty scene: ${id}`);

	for (const frame of scene.frames) {
		if (scene.control?.stepLabel && !frame.readout) throw new Error(`Missing step readout: ${id}`);
		const ids = frame.boxes.map((node) => node.id);

		if (new Set(ids).size !== ids.length || !frame.note) throw new Error(`Invalid frame: ${id}`);

		for (const node of frame.boxes) {
			if (
				node.x < 0 ||
				node.y < 0 ||
				node.x + node.width > DIAGRAM_WIDTH ||
				node.y + (node.height ?? NODE_HEIGHT) > (scene.diagramHeight ?? DIAGRAM_HEIGHT) ||
				node.lines.length > 2
			)
				throw new Error(`Invalid box ${node.id}: ${id}`);
		}
	}
}

export function getScene(id: SceneId): Scene {
	const scene = scenes[id];
	validateScene(scene, id);

	return scene;
}
