import { expect, test } from "bun:test";
import { participantId, presentParticipants } from "./participant-id";

test("同场主持人、已入会成员不再出现在邀请候选中，离开后可重邀", () => {
  const directory = ["user:`a-b`", "user:`b-c`", "user:d"];
  const remaining = (peers: { member: string }[]) => {
    const present = presentParticipants("user:⟨a-b⟩", peers);
    return directory.filter((id) => !present.has(participantId(id)));
  };
  expect(remaining([{ member: "user:⟨b-c⟩" }])).toEqual(["user:d"]);
  expect(remaining([])).toEqual(directory.slice(1));
});

test("参会人姓名匹配保留命名空间和内部字符", () => {
  const names = new Map([[participantId("user:`a-b`"), "甲"]]);
  expect(names.get(participantId("user:⟨a-b⟩"))).toBe("甲");
  for (const id of ["guest:a-b", "member:a-b", "user:a-b2", "user:⟨a-b", "user:a`-b"]) {
    expect(names.has(participantId(id))).toBe(false);
  }
});
