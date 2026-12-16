// A decorative, offline tab. No external artwork or network requests.
export function Wallpaper() {
  return <svg className="wallpaper" viewBox="0 0 900 1050" preserveAspectRatio="xMidYMid slice"
    role="img" aria-label="湖山暮色，夕阳下的帆船">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
        <stop stopColor="#53778e"/><stop offset=".53" stopColor="#e1c4ae"/><stop offset="1" stopColor="#ffb084"/>
      </linearGradient>
      <linearGradient id="lake" x1="0" y1="0" x2="0" y2="1">
        <stop stopColor="#f7b18a"/><stop offset=".5" stopColor="#729696"/><stop offset="1" stopColor="#295565"/>
      </linearGradient>
      <path id="pine" d="M0 0L-6 19 -3 18 -10 32 -5 30 -13 45 -7 43 -16 58 -2 55 -2 66 2 66 2 55 16 58 7 42 13 45 5 30 10 32 3 18 6 19Z"/>
      <filter id="paper"><feTurbulence type="fractalNoise" baseFrequency=".55" numOctaves="3" stitchTiles="stitch"/></filter>
    </defs>
    <path fill="url(#sky)" d="M0 0H900V630H0Z"/>
    <circle cx="513" cy="419" r="94" fill="#ffedbd"/>
    <path fill="#c49188" d="M0 359L96 386 152 370 350 456 410 469 479 511 637 424 688 441 811 360 900 397V625H0Z"/>
    <path fill="#877683" d="M0 369L112 400 212 435 253 430 383 490 524 556 690 497 780 441 828 432 900 359V627H0Z"/>
    <path fill="#515d71" d="M0 401L114 429 233 493 320 521 399 569 529 594 727 515 822 498 900 437V627H0Z"/>
    <path fill="url(#lake)" d="M0 603H900V1050H0Z"/>
    {Array.from({length:90},(_,i)=><path key={i} stroke="#ffe6b4" strokeWidth={1+i%3} opacity={.6-i*.006}
      d={`M${500+Math.sin(8*i)*(50+i)} ${609+3*i}h${8+i%7*9}`}/>)}
    <path fill="#345363" d="M0 494Q163 540 253 592L416 626H0ZM900 470L644 600 559 616H900Z"/>
    <g fill="#1f3947">
      <path d="M0 635L124 669 268 728 379 752 0 772Z"/>
      {Array.from({length:50},(_,i)=><use key={i} href="#pine" transform={`translate(${i*6},${684+i*1.3}) scale(${(52-i)/25*(.85+Math.sin(i*25)*.48)}) translate(0,-57)`}/>)}
      <path d="M900 649Q778 738 691 751L573 819 446 862 0 956V1050H900Z" fill="#17333c"/>
      {Array.from({length:64},(_,i)=><use key={i} href="#pine" fill="#17333c" transform={`translate(${900-i*6},${680+i*3.1}) scale(${(66-i)/20*(.95+Math.cos(i*12)*.5)}) translate(0,-57)`}/>)}
      <path d="M461 735h85l-14 10h-59Z"/>
      <path d="M504 661v68h-36Z" fill="#fff2d5"/><path d="M509 683v46h29Z" fill="#ffc994"/>
    </g>
    <path d="M330 306q12-2 19 8 5-16 21-18m-70 38q9-1 14 5 4-10 13-11m60-49q10 0 15 6 4-12 14-12" fill="none" stroke="#384859" strokeWidth="3"/>
    <path d="M0 0H900V1050H0Z" opacity=".105" filter="url(#paper)" style={{mixBlendMode:'overlay'}}/>
  </svg>;
}
