import type { CalcParams } from "./calc";

/** 单个电网存档 */
export interface PowerGridProfile {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  params: CalcParams;
  /** 保留新旧客户端在同一档案上添加的扩展元数据。 */
  [key: string]: unknown;
}

/** localStorage 根结构（key: dige_grid_profiles_v1） */
export interface ProfilesStorageState {
  version: number;
  activeProfileId: string;
  profiles: PowerGridProfile[];
  /** 保留同型根结构上的未知扩展键；不等于支持未知版本格式。 */
  [key: string]: unknown;
}

export type ProfileModalMode = "saveAs" | "rename";
