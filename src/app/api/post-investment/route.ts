export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import prisma from '@/lib/prisma'
import { authOptions, type UserRole } from '@/lib/auth'
import type { PermissionUser } from '@/lib/permissions'
import { canViewResearchProject } from '@/lib/research-permissions'
import { getAvailableFunds } from '@/lib/post-investment/funds'
import type { PostInvestAnalysisResult } from '@/lib/post-investment/analysis'

/**
 * 当前报告季度（用于统计"本季已提交/待提交"）
 * 季度结束后 45 天内仍计为上一季度（季报提交宽限期），如 Q3 截止 9/30，
 * 11/14 之前（含）都显示为 Q3 待提交，11/15 起切换为 Q4。
 */
function currentQuarter(): string {
  const now = new Date()
  const q = Math.floor(now.getMonth() / 3) // 0-based：0=Q1
  const quarterStart = new Date(now.getFullYear(), q * 3, 1)
  const GRACE_MS = 45 * 24 * 60 * 60 * 1000
  if (now.getTime() < quarterStart.getTime() + GRACE_MS) {
    const prevYear = q === 0 ? now.getFullYear() - 1 : now.getFullYear()
    const prevQ = q === 0 ? 3 : q - 1
    return `${prevYear}Q${prevQ + 1}`
  }
  return `${now.getFullYear()}Q${q + 1}`
}

/** 从分析结果提取风险等级（取风险提示与异常的最高级） */
function topRiskLevel(analysis: PostInvestAnalysisResult | null): 'high' | 'medium' | 'low' | null {
  if (!analysis) return null
  const levels = [
    ...analysis.risk_alerts.map(r => r.level),
    ...analysis.anomalies.filter(a => a.level !== 'positive').map(a => a.level),
  ] as Array<'high' | 'medium' | 'low'>
  if (levels.includes('high')) return 'high'
  if (levels.includes('medium')) return 'medium'
  if (levels.length > 0) return 'low'
  return null
}

/**
 * GET /api/post-investment
 * 投后管理列表：交割后（POST_INVESTMENT）阶段项目 + 各项目最新期 AI 分析摘要与风险
 */
export async function GET() {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: '登录已过期，请退出后重新登录' }, { status: 401 })
    }
    const currentUser: PermissionUser = { id: session.user.id, role: session.user.role as UserRole }

    const projects = await prisma.project.findMany({
      where: { followStage: 'POST_INVESTMENT' },
      select: {
        id: true, name: true, companyFullName: true, industry: true, totalAmount: true,
        postInvestFund: true, postInvestAmount: true, postInvestDate: true, postInvestConfirmed: true,
        createdById: true, updatedAt: true,
        // 项目维护人（接手后 createdById 同步变更）
        createdBy: { select: { id: true, name: true, email: true } },
        members: { select: { userId: true } },
      },
      orderBy: { updatedAt: 'desc' },
    })
    const visible = projects.filter(p =>
      canViewResearchProject(currentUser, { createdById: p.createdById, memberIds: p.members.map(m => m.userId) })
    )

    const quarter = currentQuarter()
    const items = []
    let submittedCount = 0
    let riskCount = 0
    for (const p of visible) {
      const [latestAnalysisRecord, docCount, quarterDocCount] = await Promise.all([
        prisma.postInvestAnalysis.findFirst({ where: { projectId: p.id }, orderBy: { period: 'desc' } }),
        prisma.postInvestDoc.count({ where: { projectId: p.id } }),
        prisma.postInvestDoc.count({ where: { projectId: p.id, period: quarter } }),
      ])
      let analysis: PostInvestAnalysisResult | null = null
      try {
        analysis = latestAnalysisRecord ? (JSON.parse(latestAnalysisRecord.summaryJson) as PostInvestAnalysisResult) : null
      } catch { analysis = null }
      const riskLevel = topRiskLevel(analysis)
      const submitted = quarterDocCount > 0
      if (submitted) submittedCount++
      if (riskLevel === 'high' || riskLevel === 'medium') riskCount++

      items.push({
        id: p.id,
        name: p.name,
        companyFullName: p.companyFullName,
        industry: p.industry,
        totalAmount: p.totalAmount,
        investment: p.postInvestConfirmed
          ? { fund: p.postInvestFund, amount: p.postInvestAmount, date: p.postInvestDate }
          : null,
        owner: {
          id: p.createdBy.id,
          name: p.createdBy.name || p.createdBy.email || '未知用户',
        },
        docCount,
        latestPeriod: latestAnalysisRecord?.period || null,
        latestSummary: analysis?.executive_summary || null,
        riskLevel,
        submittedThisQuarter: submitted,
        updatedAt: p.updatedAt.toISOString(),
      })
    }

    // 项目维护人筛选项（仅当前可见项目的维护人，去重后按姓名排序）
    const maintainerMap = new Map<string, string>()
    for (const p of visible) {
      maintainerMap.set(p.createdBy.id, p.createdBy.name || p.createdBy.email || '未知用户')
    }
    const maintainers = [...maintainerMap.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))

    return NextResponse.json({
      projects: items,
      stats: {
        total: visible.length,
        quarter,
        submitted: submittedCount,
        pending: visible.length - submittedCount,
        riskCount,
      },
      funds: await getAvailableFunds(),
      maintainers,
    })
  } catch (error) {
    console.error('Post-investment list error:', error)
    return NextResponse.json({ error: '获取投后项目列表失败' }, { status: 500 })
  }
}
