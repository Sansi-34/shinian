/**
 * 拾念 SHINIAN 应用品牌图标（纯矢量内联 SVG，离线零请求，与桌面端/Favicon 资产保持 100% 一致）
 */
export default function ShinianLogoMark({
  size = 44,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <rect
        x="4"
        y="4"
        width="504"
        height="504"
        rx="84"
        fill="#19191B"
        stroke="#2B2C31"
        strokeWidth="5.5"
      />
      <g stroke="#F0EFED" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M 328 376 H 172 A 15 15 0 0 1 157 361 V 141 A 15 15 0 0 1 172 126 H 301 L 355 180 V 288" />
        <path d="M 301 126 V 168 A 12 12 0 0 0 313 180 H 355" />
        <path d="M 193 193 H 274 M 193 223 H 319 M 193 253 H 319 M 193 283 H 274 M 193 313 H 253" />
        <path d="M 308 316 L 388 264 L 365 373 Z" />
      </g>
      <circle cx="388" cy="264" r="13.5" fill="#F0EFED" />
      <circle cx="365" cy="373" r="13.5" fill="#F0EFED" />
      <circle cx="308" cy="316" r="19.5" fill="#7CAEF5" />
    </svg>
  );
}
