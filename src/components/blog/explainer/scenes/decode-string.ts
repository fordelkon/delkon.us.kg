import { cells, example, frame, label, line, mark } from "./examples.ts";
import { edge, type Frame } from "./types.ts";

function trace(input: string) {
	const chars = [...input];
	const stack: { prefix: string; repeat: number }[] = [];
	const frames: Frame[] = [];
	let curr = "";
	let num = 0;

	for (const [index, char] of chars.entries()) {
		const edges = [line("stack", "M16 94 V178 H144 V94")];
		let operation: string;
		let note: string;

		if (char === "[") {
			stack.push({ prefix: curr, repeat: num });
			operation = `压入 ("${curr}", ${num})`;
			note = `读到 [，保存前缀 "${curr}" 和倍率 ${num}。进入括号后，curr 从空串开始，num 归零。`;
			curr = "";
			num = 0;
			edges.push(edge("push", "M193 138 H149", true));
		} else if (char === "]") {
			const outer = stack.pop();

			if (!outer) throw new Error("Closing bracket has no saved context");

			operation = `"${outer.prefix}" + "${curr}" × ${outer.repeat}`;
			curr = outer.prefix + curr.repeat(outer.repeat);
			note = `读到 ]，弹出 ("${outer.prefix}", ${outer.repeat})。将括号内的片段重复 ${outer.repeat} 次，接回前缀 "${outer.prefix}"，得到 "${curr}"。`;
			edges.push(edge("pop", "M149 138 H193", true));
		} else if (char >= "0" && char <= "9") {
			operation = `num ← ${num} × 10 + ${char}`;
			num = num * 10 + Number(char);
			note = `读到数字 ${char}，倍率累积为 ${num}。当前层的前缀 "${curr}" 留在原处，等到 [ 再一起入栈。`;
		} else {
			operation = `curr ← "${curr}" + "${char}"`;
			curr += char;
			note = `读到字母 ${char}，追加到当前层，得到 "${curr}"。`;
		}

		const boxes = [
			...cells("input", chars, 8, [index], 32),
			label("stack-heading", 80, 65, "外层栈", 120),
			label("current-heading", 273, 65, "当前层", 150),
			label("num", 273, 98, `num = ${num}`, 150),
			label("curr", 273, 126, "curr", 150),
			mark("buffer", 196, 143, 154, 35, `"${curr}"`, "cell"),
			label("operation", 180, 204, operation, 344),
		];

		if (!stack.length) boxes.push(label("empty", 80, 154, "空栈"));

		for (const [depth, { prefix, repeat }] of stack.entries()) {
			boxes.push(
				mark(
					`frame-${depth}`,
					22,
					138 - depth * 36,
					116,
					36,
					`("${prefix}", ${repeat})`,
					"cell",
					depth === stack.length - 1,
				),
			);
		}

		frames.push(frame(note, boxes, edges));
	}

	return frames;
}

export const scene = example(
	"每读到一个 ]，哪一层前缀会恢复？",
	"粗框标出刚读到的字符。左侧栈帧从下往上叠，每帧保存（外层前缀，倍率）。右侧显示读完这个字符后的当前层。",
	222,
	...trace("a3[b2[c]d]"),
);
