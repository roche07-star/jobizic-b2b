import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { notifyMembersByRole } from '@/lib/notifications'
import { reportSecurityEvent, extractIpFromHeaders } from '@/lib/security-reporter'
import { runSecurityChecks } from '@/lib/security-checks'
import { getServerProfile } from '@/lib/supabase-server'

export async function GET(req: NextRequest) {
  try {
    const organizationId = req.nextUrl.searchParams.get('organization_id')
    const role = req.nextUrl.searchParams.get('role')
    const userEmail = req.nextUrl.searchParams.get('user_email')
    const status = req.nextUrl.searchParams.get('status')
    const search = req.nextUrl.searchParams.get('search')
    const skillSearch = req.nextUrl.searchParams.get('skill_search')
    const source = req.nextUrl.searchParams.get('source')
    const limit = parseInt(req.nextUrl.searchParams.get('limit') || '50')
    const offset = parseInt(req.nextUrl.searchParams.get('offset') || '0')

    // ⚠️ CRITICAL: 아래 분석 필드들은 화면 표시에 필수입니다. 절대 삭제하지 마세요!
    // - career_summary, strength_summary, weakness_summary, career_trajectory
    // - skills, tech_stack, education, ideal_roles, key_highlights
    // - phone, birth_year, location, market_value, tags
    let q = supabaseAdmin
      .from('candidates')
      .select(`
        id,
        name,
        email,
        phone,
        birth_year,
        location,
        source,
        current_company,
        current_position,
        total_experience_years,
        career_summary,
        education,
        skills,
        tech_stack,
        ideal_roles,
        market_value,
        strength_summary,
        weakness_summary,
        career_trajectory,
        key_highlights,
        tags,
        status,
        job_search_status,
        created_at,
        created_by,
        organization_id,
        metadata,
        raw_resume,
        organization:organizations(id, name),
        created_by_user:profiles!fk_candidates_created_by_profile(id, full_name, email),
        pipeline:pipeline!pipeline_candidate_id_fkey(
          id,
          stage,
          is_active,
          job_descriptions(company, position)
        )
      `, { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1)

    // Role별 필터링
    console.log('[candidates] User:', userEmail, 'Role:', role)

    // Role별 후보자 필터링
    if (role === 'admin') {
      // Admin: organization_id로 조직 선택 가능
      if (organizationId) {
        q = q.eq('organization_id', organizationId)
      }
    } else if ((role === 'owner' || role === 'manager') && userEmail) {
      // Owner/Manager: 본인 + Operator가 등록한 후보자
      const { data: userProfile } = await supabaseAdmin
        .from('profiles')
        .select('id, organization_id')
        .eq('email', userEmail)
        .single()

      if (!userProfile?.organization_id) {
        console.warn('[candidates] Owner/Manager has no organization_id:', userEmail)
        return NextResponse.json({ candidates: [] }, { status: 200 })
      }

      console.log('[candidates] Owner/Manager: Filtering by organization_id:', userProfile.organization_id)
      q = q.eq('organization_id', userProfile.organization_id)

      // Operator들의 이메일 조회
      const { data: operators } = await supabaseAdmin
        .from('profiles')
        .select('email')
        .eq('organization_id', userProfile.organization_id)
        .eq('role', 'operator')

      const operatorEmails = operators?.map(o => o.email) || []
      const allowedCreators = [userEmail, ...operatorEmails]

      console.log('[candidates] Owner/Manager can see candidates from:', allowedCreators)
      q = q.in('created_by', allowedCreators)

    } else if ((role === 'headhunter' || role === 'operator') && userEmail) {
      // Headhunter/Operator: 본인만
      const { data: userProfile } = await supabaseAdmin
        .from('profiles')
        .select('organization_id')
        .eq('email', userEmail)
        .single()

      if (!userProfile?.organization_id) {
        console.warn('[candidates] User has no organization_id:', userEmail)
        return NextResponse.json({ candidates: [] }, { status: 200 })
      }

      console.log('[candidates] Headhunter/Operator: Filtering by organization_id:', userProfile.organization_id, 'and created_by:', userEmail)
      q = q.eq('organization_id', userProfile.organization_id)
      q = q.eq('created_by', userEmail)
    }

    // Status별 카운트 계산 (필터 적용 전 전체 데이터 기준)
    const statusCounts: Record<string, number> = {}
    const statuses = ['신규', '검토중', '제안중', '합격', '보류']

    for (const s of statuses) {
      let countQuery = supabaseAdmin
        .from('candidates')
        .select('id', { count: 'exact', head: true })

      // 동일한 role/organization 필터 적용
      if (role && role !== 'admin' && userEmail) {
        const { data: userProfile } = await supabaseAdmin
          .from('profiles')
          .select('id, organization_id')
          .eq('email', userEmail)
          .single()

        if (userProfile?.organization_id) {
          countQuery = countQuery.eq('organization_id', userProfile.organization_id)

          if (role === 'headhunter' || role === 'operator') {
            countQuery = countQuery.eq('created_by', userEmail)
          } else if (role === 'owner' || role === 'manager') {
            const { data: operators } = await supabaseAdmin
              .from('profiles')
              .select('email')
              .eq('organization_id', userProfile.organization_id)
              .eq('role', 'operator')

            const operatorEmails = operators?.map(o => o.email) || []
            const allowedCreators = [userEmail, ...operatorEmails]
            countQuery = countQuery.in('created_by', allowedCreators)
          }
        }
      } else if (organizationId && role === 'admin') {
        countQuery = countQuery.eq('organization_id', organizationId)
      }

      const { count: statusCount } = await countQuery.eq('status', s)
      statusCounts[s] = statusCount || 0
    }

    if (status) q = q.eq('status', status)
    if (source) q = q.eq('source', source)
    if (search) {
      // HH#123 또는 HH123 형태로 검색하면 headhunter_local_id JSONB 필드에서 직접 조회
      const hhMatch = search.match(/^HH#?(\d+)$/i)
      if (hhMatch) {
        q = q.filter('metadata->>headhunter_local_id', 'eq', hhMatch[1])
      } else {
        q = q.or(`name.ilike.%${search}%,email.ilike.%${search}%,current_company.ilike.%${search}%,current_position.ilike.%${search}%,career_summary.ilike.%${search}%`)
      }
    }
    if (skillSearch) {
      q = q.or(`skills::text.ilike.%${skillSearch}%,tech_stack::text.ilike.%${skillSearch}%,ideal_roles::text.ilike.%${skillSearch}%,tags::text.ilike.%${skillSearch}%`)
    }

    const { data, error, count } = await q
    if (error) {
      console.error('[candidates] Query error:', error)
      console.error('[candidates] Error details:', JSON.stringify(error, null, 2))
      return NextResponse.json({
        error: error.message,
        details: error.details,
        hint: error.hint,
        code: error.code
      }, { status: 500 })
    }
    console.log('[candidates] Found:', data?.length, 'candidates for user:', userEmail)
    if (data && data.length > 0) {
      console.log('[candidates] Sample created_by values:', data.slice(0, 3).map(c => c.created_by))
    }
    return NextResponse.json({
      candidates: data ?? [],
      total: count || 0,
      statusCounts,
      hasMore: (offset + limit) < (count || 0),
      offset,
      limit
    })
  } catch (e) {
    console.error('[api/candidates GET]', e)
    return NextResponse.json({ error: '조회 중 오류가 발생했습니다.' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  try {
    // 서버 간 내부 호출 (Adam → Eve) 허용: X-API-Key 헤더로 인증
    const internalKey = req.headers.get('x-api-key')
    const isInternalCall = !!process.env.ADAM_TO_EVE_API_KEY && internalKey === process.env.ADAM_TO_EVE_API_KEY

    if (!isInternalCall) {
      const user = await getServerProfile()
      if (!user || !user.is_active) {
        reportSecurityEvent({
          event_type: 'unauthorized_access',
          severity: 'HIGH',
          source_ip: extractIpFromHeaders(req.headers),
          rule_id: 'SEC-013',
          request_path: '/api/candidates',
          http_method: 'POST',
          status_code: 401,
          event_detail: { resource: 'candidates', action: 'create' },
        })
        return NextResponse.json({ error: '인증이 필요합니다.' }, { status: 401 })
      }
    }

    const body = await req.json()

    // 보안 검사: SQL 인젝션, XSS, 버퍼 오버플로우
    const secCheck = runSecurityChecks(
      { name: body.name, email: body.email, phone: body.phone, location: body.location, current_company: body.current_company, current_position: body.current_position },
      { name: 100, email: 254, phone: 20, location: 300, current_company: 200, current_position: 200 },
      req,
      '/api/candidates',
    )
    if (secCheck.blocked) {
      return NextResponse.json({ error: '입력값에 허용되지 않는 내용이 포함되어 있습니다.' }, { status: 400 })
    }

    // 1️⃣ 문자열 "null", "undefined", 빈 문자열을 진짜 null로 변환
    // ⚠️ NOT NULL 필드는 제외 (name, raw_resume)
    const notNullFields = ['name', 'raw_resume']
    Object.keys(body).forEach(key => {
      if (!notNullFields.includes(key)) {
        if (body[key] === "null" || body[key] === "undefined" || body[key] === "") {
          body[key] = null
        }
      }
    })

    // 1-1️⃣ NOT NULL 필드 기본값 보장
    if (!body.raw_resume || body.raw_resume === "null" || body.raw_resume === "undefined") {
      body.raw_resume = '' // 빈 문자열이라도 NOT NULL 위반 방지
    }
    if (!body.name || body.name === "null" || body.name === "undefined") {
      body.name = '[이름 없음]' // 기본값
    }

    // 2️⃣ INTEGER 필드 변환
    const intFields = ['total_experience_years', 'contact_count']
    intFields.forEach(field => {
      if (body[field] !== null && body[field] !== undefined) {
        const parsed = parseInt(body[field])
        body[field] = isNaN(parsed) ? null : parsed
      }
    })

    // 3️⃣ TEXT[] 배열 필드 변환 (문자열 → 배열)
    const arrayFields = [
      'education', 'skills', 'tech_stack', 'certifications', 'languages',
      'ideal_roles', 'key_highlights', 'tags'
    ]
    arrayFields.forEach(field => {
      if (body[field] === null || body[field] === undefined) {
        return // null은 그대로 유지
      }
      if (typeof body[field] === 'string') {
        try {
          body[field] = JSON.parse(body[field])
        } catch (e) {
          console.warn(`[candidates POST] Failed to parse ${field}:`, body[field])
          body[field] = null
        }
      }
      // 배열이 아니면 null로
      if (body[field] !== null && !Array.isArray(body[field])) {
        body[field] = null
      }
    })

    // 4️⃣ JSONB 필드 변환
    if (body.metadata && typeof body.metadata === 'string') {
      try {
        body.metadata = JSON.parse(body.metadata)
      } catch (e) {
        console.warn('[candidates POST] Failed to parse metadata:', body.metadata)
        body.metadata = {}
      }
    }

    // 5️⃣ 기본 status 설정
    if (!body.status) {
      body.status = '신규'
    }

    // organization_id가 null이면 created_by의 organization_id를 자동 설정
    if (!body.organization_id && body.created_by) {
      const { data: profile } = await supabaseAdmin
        .from('profiles')
        .select('organization_id')
        .eq('email', body.created_by)
        .single()

      if (profile?.organization_id) {
        body.organization_id = profile.organization_id
        console.log('[candidates POST] organization_id 자동 설정:', body.organization_id)
      }
    }

    const { data, error } = await supabaseAdmin
      .from('candidates')
      .insert(body)
      .select('id, name, current_position, organization_id, created_by')
      .single()
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })

    // 새 후보자 등록 알림 - owner/PM에게 (본인 제외)
    if (data.organization_id && data.created_by) {
      const { data: creator } = await supabaseAdmin
        .from('profiles')
        .select('id, full_name')
        .eq('email', data.created_by)
        .single()

      if (creator) {
        await notifyMembersByRole(
          data.organization_id,
          ['owner', 'headhunter'], // owner와 PM에게만 알림
          {
            type: 'new_candidate',
            title: '새 후보자 등록',
            message: `${data.name} (${data.current_position || '포지션 미상'}) 후보자가 등록되었습니다.`,
            relatedId: data.id,
            relatedType: 'candidate',
            actionUrl: '/candidates',
            senderId: creator.id,
            senderName: creator.full_name || data.created_by,
          }
        )
      }
    }

    return NextResponse.json({ id: data.id })
  } catch (e) {
    console.error('[api/candidates POST]', e)
    return NextResponse.json({ error: '저장 중 오류가 발생했습니다.' }, { status: 500 })
  }
}
