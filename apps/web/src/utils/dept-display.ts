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

/** 用部门字典补全 parentId / parent / parentName（项目接口偶发缺上级时仍能显示一级） */
export function resolveDept(d: DeptLike | null | undefined, byId?: Map<string, DeptLike>): DeptLike | null {
  if (!d) return null;
  const full = d.id && byId?.get(d.id);
  if (!full) return d;
  return {
    ...full,
    ...d,
    name: d.name || full.name,
    parentId: d.parentId ?? full.parentId ?? null,
    parent: d.parent ?? full.parent ?? null,
    parentName: d.parentName ?? full.parent?.name ?? full.parentName ?? null,
  };
}

/** 二级部门的一级名称（API parent / 压平 parentName / 字典反查） */
export function deptParentName(d: DeptLike | null | undefined, byId?: Map<string, DeptLike>): string | null {
  const resolved = resolveDept(d, byId) || d;
  if (!resolved) return null;
  const fromParent = resolved.parent?.name || resolved.parentName || null;
  if (fromParent) return fromParent;
  if (resolved.parentId && byId?.has(resolved.parentId)) return byId.get(resolved.parentId)!.name || null;
  return null;
}

/** 展示名：一级=本名；二级=「一级 / 二级」 */
export function deptLabel(d: DeptLike | null | undefined, byId?: Map<string, DeptLike>): string {
  const resolved = resolveDept(d, byId) || d;
  if (!resolved?.name) return '';
  const parent = deptParentName(resolved, byId);
  return parent ? `${parent} / ${resolved.name}` : resolved.name;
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
