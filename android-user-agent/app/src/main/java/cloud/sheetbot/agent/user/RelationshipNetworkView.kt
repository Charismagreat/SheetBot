package cloud.sheetbot.agent.user

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

data class NetworkMapNode(
    val profile: RelProfile,
    val displayName: String,
    val primaryTag: String,
    val ring: Int, // 1: 핵심/주의, 2: 중간, 3: 외곽
    var x: Float = 0f,
    var y: Float = 0f,
    val bounds: RectF = RectF()
)

/**
 * 🗺️ 100% 네이티브 인터랙티브 인맥 관계도 캔버스 뷰
 * - 두 손가락 핀치 줌 (45% ~ 300%) + 한 손가락 드래그 패닝 + 더블탭 리셋/줌
 * - 3중 방사형 궤도 알약(Pill) 카드형 노드 (겹침 최소화 + 주소록 치환 이름 표시)
 * - 노드 탭 히트테스트 -> 하단 미니 프리뷰 & 네이티브 상세 모달 직결
 */
class RelationshipNetworkView(context: Context) : View(context) {

    private val density = context.resources.displayMetrics.density
    private fun dp(v: Float): Float = v * density
    private fun sp(v: Float): Float = v * context.resources.displayMetrics.scaledDensity

    private var ownerLabel: String = "나"
    private var nodes: List<NetworkMapNode> = emptyList()
    private var selectedKey: String? = null

    private var scaleFactor: Float = 1f
    private var translateX: Float = 0f
    private var translateY: Float = 0f
    private var needsAutoFit: Boolean = true

    var onNodeSelected: ((NetworkMapNode?) -> Unit)? = null
    var onZoomChanged: ((Int) -> Unit)? = null

    // 페인트 객체 (재할당 없이 60fps 렌더링)
    private val orbitPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = dp(1f)
        color = Color.parseColor("#E2E8F0")
        pathEffect = DashPathEffect(floatArrayOf(dp(5f), dp(4f)), 0f)
    }
    private val edgePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = dp(1.1f)
        color = Color.parseColor("#CBD5E1")
    }
    private val edgeActivePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = dp(2.4f)
        color = Color.parseColor("#4F46E5")
    }
    private val centerGlowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
        color = Color.parseColor("#E0E7FF")
    }
    private val centerCirclePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
        color = Color.parseColor("#4F46E5")
    }
    private val centerTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textSize = sp(11.5f)
        typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
        textAlign = Paint.Align.CENTER
    }
    private val pillBgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
        color = Color.WHITE
    }
    private val pillStrokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = dp(1.2f)
    }
    private val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
    }
    private val nodeNamePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#0F172A")
        textSize = sp(10.5f)
        typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
    }
    private val nodeScorePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#64748B")
        textSize = sp(9.5f)
        typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
        textAlign = Paint.Align.RIGHT
    }

    private var worldRadiusX: Float = dp(340f)
    private var worldRadiusY: Float = dp(420f)
    private var ringRadii: List<Pair<Float, Float>> = emptyList()

    private val scaleDetector = ScaleGestureDetector(
        context,
        object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                val prev = scaleFactor
                val next = (scaleFactor * detector.scaleFactor).coerceIn(0.45f, 3.0f)
                val ratio = next / prev
                val fx = detector.focusX
                val fy = detector.focusY
                translateX = fx - (fx - translateX) * ratio
                translateY = fy - (fy - translateY) * ratio
                scaleFactor = next
                onZoomChanged?.invoke((scaleFactor * 100).toInt())
                invalidate()
                return true
            }
        }
    )

    private val gestureDetector = GestureDetector(
        context,
        object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean = true

            override fun onScroll(
                e1: MotionEvent?,
                e2: MotionEvent,
                distanceX: Float,
                distanceY: Float
            ): Boolean {
                translateX -= distanceX
                translateY -= distanceY
                invalidate()
                return true
            }

            override fun onDoubleTap(e: MotionEvent): Boolean {
                if (scaleFactor > 1.35f) {
                    resetView()
                } else {
                    val targetScale = 1.85f
                    val ratio = targetScale / scaleFactor
                    translateX = e.x - (e.x - translateX) * ratio
                    translateY = e.y - (e.y - translateY) * ratio
                    scaleFactor = targetScale
                    onZoomChanged?.invoke((scaleFactor * 100).toInt())
                    invalidate()
                }
                return true
            }

            override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
                val wx = (e.x - translateX) / scaleFactor
                val wy = (e.y - translateY) / scaleFactor
                val hitPad = dp(6f)
                val hit = nodes.firstOrNull { n ->
                    wx >= n.bounds.left - hitPad &&
                        wx <= n.bounds.right + hitPad &&
                        wy >= n.bounds.top - hitPad &&
                        wy <= n.bounds.bottom + hitPad
                }
                selectedKey = hit?.profile?.contactKey
                onNodeSelected?.invoke(hit)
                invalidate()
                return true
            }
        }
    )

    fun setData(owner: String, items: List<Pair<RelProfile, String>>) {
        ownerLabel = owner.ifBlank { "나" }
        selectedKey = null

        // 3중 궤도 분류: 1링(주의·보통·가족·VIP 핵심) / 2링(중간) / 3링(외곽 거래처·기타)
        val ring1 = mutableListOf<Pair<RelProfile, String>>()
        val ring2 = mutableListOf<Pair<RelProfile, String>>()
        val ring3 = mutableListOf<Pair<RelProfile, String>>()

        items.forEach { pair ->
            val p = pair.first
            val tags = p.lockedLabels + p.autoLabels
            val isCore = p.riskScore >= 22 ||
                tags.any { it.contains("가족") || it.contains("VIP") || it.contains("채권") || it.contains("채무") }
            val isBiz = tags.any { it.contains("거래처") || it.contains("공급사") }
            when {
                isCore && ring1.size < 10 -> ring1.add(pair)
                !isBiz && ring2.size < 16 -> ring2.add(pair)
                else -> ring3.add(pair)
            }
        }

        // 1링이 너무 적으면 2링/3링에서 핵심 신뢰 순으로 보충해 균형감 확보
        while (ring1.size < 6 && ring2.isNotEmpty()) {
            ring1.add(ring2.removeAt(0))
        }
        while (ring1.size < 6 && ring3.isNotEmpty()) {
            ring1.add(ring3.removeAt(0))
        }

        val r1x = dp(128f)
        val r1y = dp(148f)
        val r2x = dp(228f + max(0, ring2.size - 12) * 8f)
        val r2y = dp(268f + max(0, ring2.size - 12) * 9f)
        val r3x = dp(335f + max(0, ring3.size - 16) * 10f)
        val r3y = dp(395f + max(0, ring3.size - 16) * 11f)

        ringRadii = listOf(r1x to r1y, r2x to r2y, r3x to r3y)
        worldRadiusX = r3x + dp(95f)
        worldRadiusY = r3y + dp(65f)

        val built = mutableListOf<NetworkMapNode>()
        fun placeRing(list: List<Pair<RelProfile, String>>, ringIdx: Int, rx: Float, ry: Float, startAngleDeg: Double) {
            if (list.isEmpty()) return
            val step = (2.0 * PI) / list.size
            val offsetRad = Math.toRadians(startAngleDeg)
            list.forEachIndexed { idx, (p, dispName) ->
                val angle = offsetRad + idx * step
                val cx = (cos(angle) * rx).toFloat()
                val cy = (sin(angle) * ry).toFloat()
                val tag = (p.lockedLabels.firstOrNull() ?: p.autoLabels.firstOrNull()).orEmpty()
                val shortName = if (dispName.length > 9) dispName.take(8) + "…" else dispName
                val textW = nodeNamePaint.measureText(shortName)
                val pillW = max(dp(74f), min(dp(132f), textW + dp(44f)))
                val pillH = dp(26f)
                val node = NetworkMapNode(
                    profile = p,
                    displayName = dispName,
                    primaryTag = tag,
                    ring = ringIdx,
                    x = cx,
                    y = cy,
                    bounds = RectF(cx - pillW / 2f, cy - pillH / 2f, cx + pillW / 2f, cy + pillH / 2f)
                )
                built.add(node)
            }
        }

        placeRing(ring1, 1, r1x, r1y, -90.0)
        placeRing(ring2, 2, r2x, r2y, -72.0)
        placeRing(ring3, 3, r3x, r3y, -55.0)

        nodes = built
        needsAutoFit = true
        if (width > 0 && height > 0) {
            fitToScreen()
        }
        invalidate()
    }

    fun fitToScreen() {
        if (width <= 0 || height <= 0) return
        val maxRingIdx = nodes.maxOfOrNull { it.ring } ?: 1
        val (rx, ry) = ringRadii.getOrElse(maxRingIdx - 1) { dp(240f) to dp(280f) }
        val contentW = (rx + dp(80f)) * 2f
        val contentH = (ry + dp(56f)) * 2f
        val fitScale = min(width / contentW, height / contentH).coerceIn(0.48f, 1.15f)
        scaleFactor = fitScale
        translateX = width / 2f
        translateY = height / 2f
        needsAutoFit = false
        onZoomChanged?.invoke((scaleFactor * 100).toInt())
        invalidate()
    }

    fun resetView() {
        fitToScreen()
    }

    fun zoomBy(multiplier: Float) {
        if (width <= 0 || height <= 0) return
        val prev = scaleFactor
        val next = (scaleFactor * multiplier).coerceIn(0.45f, 3.0f)
        val ratio = next / prev
        val cx = width / 2f
        val cy = height / 2f
        translateX = cx - (cx - translateX) * ratio
        translateY = cy - (cy - translateY) * ratio
        scaleFactor = next
        onZoomChanged?.invoke((scaleFactor * 100).toInt())
        invalidate()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (needsAutoFit && w > 0 && h > 0) {
            fitToScreen()
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        var handled = scaleDetector.onTouchEvent(event)
        if (!scaleDetector.isInProgress) {
            handled = gestureDetector.onTouchEvent(event) || handled
        }
        return handled || super.onTouchEvent(event)
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        canvas.drawColor(Color.parseColor("#F8FAFC"))

        canvas.save()
        canvas.translate(translateX, translateY)
        canvas.scale(scaleFactor, scaleFactor)

        // 1. 3중 궤도 점선
        val maxRing = nodes.maxOfOrNull { it.ring } ?: 1
        ringRadii.take(maxRing).forEach { (rx, ry) ->
            canvas.drawOval(-rx, -ry, rx, ry, orbitPaint)
        }

        // 2. 중심 -> 각 노드 연결선
        for (n in nodes) {
            val isSel = n.profile.contactKey == selectedKey
            if (isSel) {
                canvas.drawLine(0f, 0f, n.x, n.y, edgeActivePaint)
            } else {
                canvas.drawLine(0f, 0f, n.x, n.y, edgePaint)
            }
        }

        // 3. 알약(Pill) 카드형 노드
        for (n in nodes) {
            val p = n.profile
            val isSel = p.contactKey == selectedKey
            val (dotHex, borderHex, bgHex) = when {
                isSel -> Triple("#4F46E5", "#4F46E5", "#EEF2FF")
                p.riskScore >= 65 -> Triple("#E11D48", "#FDA4AF", "#FFF1F2")
                p.riskScore >= 40 -> Triple("#F59E0B", "#FCD34D", "#FFFBEB")
                p.riskScore >= 22 -> Triple("#2563EB", "#93C5FD", "#EFF6FF")
                else -> Triple("#10B981", "#A7F3D0", "#FFFFFF")
            }

            pillBgPaint.color = Color.parseColor(bgHex)
            pillStrokePaint.color = Color.parseColor(borderHex)
            pillStrokePaint.strokeWidth = if (isSel) dp(2.2f) else dp(1.1f)
            val corner = dp(13f)
            canvas.drawRoundRect(n.bounds, corner, corner, pillBgPaint)
            canvas.drawRoundRect(n.bounds, corner, corner, pillStrokePaint)

            // 좌측 상태 점
            dotPaint.color = Color.parseColor(dotHex)
            canvas.drawCircle(n.bounds.left + dp(10f), n.y, dp(3.5f), dotPaint)

            // 이름 텍스트
            val shortName = if (n.displayName.length > 9) n.displayName.take(8) + "…" else n.displayName
            val textBaseline = n.y - (nodeNamePaint.descent() + nodeNamePaint.ascent()) / 2f
            canvas.drawText(shortName, n.bounds.left + dp(18f), textBaseline, nodeNamePaint)

            // 우측 신뢰도 숫자
            val scoreBaseline = n.y - (nodeScorePaint.descent() + nodeScorePaint.ascent()) / 2f
            canvas.drawText("${p.trustScore}", n.bounds.right - dp(8f), scoreBaseline, nodeScorePaint)
        }

        // 4. 중심 노드 (나)
        canvas.drawCircle(0f, 0f, dp(34f), centerGlowPaint)
        canvas.drawCircle(0f, 0f, dp(26f), centerCirclePaint)
        val crownBase = -dp(3f)
        canvas.drawText("👑", 0f, crownBase, centerTextPaint)
        val shortOwner = if (ownerLabel.length > 5) ownerLabel.take(4) + "…" else ownerLabel
        canvas.drawText(shortOwner, 0f, dp(12f), centerTextPaint)

        canvas.restore()
    }
}
