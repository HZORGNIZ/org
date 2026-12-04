/** 部门两级展示：一级在前，二级带一级归属 */

export type DeptLike = {
  id: string;
  name: string;
  parentId?: string | null;
  parent?: { id?: string; name?: string | null } | null;
  parentName?: string | null;
  sortOrder?: number | null;
  createdAt?: string | null;
};

/** 二级部门的一级名称（API parent / 压平 parentName / 字典反查） */
export function deptParentName(d: DeptLike | null | undefined, byId?: Map<string, DeptLike>): string | null {
  if (!d) return null;
  const fromParent = d.parent?.name || d.parentName || null;
  if (fromParent) return fromParent;
  if (d.parentId && byId?.has(d.parentId)) return byId.get(d.parentId)!.name || null;
  return null;
}

/** 展示名：一级=本名；二级=「一级 / 二级」 */
export function deptLabel(d: DeptLike | null | undefined, byId?: Map<string, DeptLike>): string {
  if (!d?.name) return '';
  const parent = deptParentName(d, byId);
  return parent ? `${parent} / ${d.name}` : d.name;
}

/** 按「一级 → 其下二级」排序；同级保持原 sortOrder/createdAt 顺序 */
export function sortDeptsTree<T extends DeptLike>(list: T[]): T[] {
  if (!list?.length) return [];
  const children = new Map<string, T[]>();
  for (const d of list) {
    if (!d.parentId) continue;
    const arr = children.get(d.parentId) || [];
    arr.push(d);
    children.set(d.parentId, arr);
  }
  const rows: T[] = [];
  for (const d of list.filter((x) => !x.parentId)) {
    rows.push(d);
    for (const c of children.get(d.id) || []) rows.push(c);
  }
  for (const d of list.filter((x) => x.parentId && !list.some((p) => p.id === x.parentId))) {
    rows.push(d);
  }
  return rows;
}
