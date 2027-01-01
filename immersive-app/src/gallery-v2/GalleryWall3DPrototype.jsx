import { useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import * as THREE from "three";
import { Text, Html, useTexture } from "@react-three/drei";
import GalleryWall3D from "./GalleryWall3D";
import AppDialog from "../components/AppDialog.jsx";
import { supabase } from "../supabaseClient.js";
import { getCheckoutApiUrl, isCheckoutAvailable, readCheckoutRedirect } from "../checkoutApi.js";
import logoImage from "../logo-cropped.png";
import SponsorPanel from "../components/sponsors/SponsorPanel.jsx";
import SponsorModal from "../components/sponsors/SponsorModal.jsx";

// Wood051 walnut finish shared with the Lobby architectural doors.
function HomeWalnutMaterial({ tint = "#ffffff", roughness = 0.72 }) {
  const [colorMap, normalMap, roughnessMap] = useTexture([
    "/textures/Wood051_1K-JPG_Color.jpg",
    "/textures/Wood051_1K-JPG_NormalGL.jpg",
    "/textures/Wood051_1K-JPG_Roughness.jpg",
  ]);
  colorMap.colorSpace = THREE.SRGBColorSpace;
  colorMap.anisotropy = 8;
  normalMap.anisotropy = 8;
  roughnessMap.anisotropy = 8;
  return (
    <meshStandardMaterial
      color={tint}
      map={colorMap}
      normalMap={normalMap}
      normalScale={new THREE.Vector2(0.32, 0.32)}
      roughnessMap={roughnessMap}
      roughness={roughness}
      metalness={0}
    />
  );
}

function PremiumPlasterInfoWall() {
  const texture = useTexture(
    "/textures/Plaster001_1K-JPG_Color.jpg"
  );

  useEffect(() => {
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(8, 4);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 8;
    texture.needsUpdate = true;
  }, [texture]);

  return (
    <mesh
      position={[0, 3, 20]}
      rotation={[0, Math.PI, 0]}
    >
      <planeGeometry args={[30, 10]} />
      <meshStandardMaterial
        map={texture}
        color="#ffffff"
        roughness={0.85}
        metalness={0}
      />
    </mesh>
  );
}

function PremiumPlasterCeiling() {
  const sourceTexture = useTexture(
    "/textures/Plaster001_1K-JPG_Color.jpg"
  );

  const ceilingTexture = useMemo(() => {
    const texture = sourceTexture.clone();

    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(6, 6);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 8;
    texture.needsUpdate = true;

    return texture;
  }, [sourceTexture]);

  useEffect(() => {
    return () => ceilingTexture.dispose();
  }, [ceilingTexture]);

  return (
    <mesh
      position={[0, 8, 5]}
      rotation={[Math.PI / 2, 0, 0]}
    >
      <planeGeometry args={[30, 30]} />
      <meshStandardMaterial
  map={ceilingTexture}
  color="#fffaf0"
  roughness={0.95}
  metalness={0}
  emissive="#ffffff"
  emissiveIntensity={0.12}
  side={THREE.DoubleSide}
/>
    </mesh>
  );
}

function PremiumOakFloor() {
  const texture = useTexture(
  "/textures/WoodFloor039_1K-JPG_Color.jpg"
);

  useEffect(() => {
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(6, 6);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.needsUpdate = true;
  }, [texture]);

  return (
    <mesh
      position={[0, -2, 5]}
      rotation={[-Math.PI / 2, 0, 0]}
      receiveShadow
    >
      <planeGeometry args={[30, 30]} />
      <meshStandardMaterial
  map={texture}
  color="#ffffff"
  roughness={0.85}
  metalness={0}
/>
    </mesh>
  );
}

function StreetViewLookControls() {
  const { camera, gl } = useThree();
  const dragging = useRef(false);
  const lastX = useRef(0);
  const lastY = useRef(0);
  const yaw = useRef(0);
  const pitch = useRef(0);

  useEffect(() => {
    camera.rotation.order = "YXZ";

    function start(x, y) {
      dragging.current = true;
      lastX.current = x;
      lastY.current = y;
    }

    function move(x, y) {
      if (!dragging.current) return;

      const dx = x - lastX.current;
      const dy = y - lastY.current;

      lastX.current = x;
      lastY.current = y;

      yaw.current -= dx * 0.004;
      pitch.current -= dy * 0.004;

      pitch.current = Math.max(
        -Math.PI / 3.2,
        Math.min(Math.PI / 3.2, pitch.current)
      );

      camera.rotation.y = yaw.current;
      camera.rotation.x = pitch.current;
    }

    function end() {
      dragging.current = false;
    }

    function onMouseDown(e) {
      start(e.clientX, e.clientY);
    }

    function onMouseMove(e) {
      move(e.clientX, e.clientY);
    }

    function onMouseUp() {
      end();
    }

    function onTouchStart(e) {
      if (e.touches.length !== 1) return;
      start(e.touches[0].clientX, e.touches[0].clientY);
    }

    function onTouchMove(e) {
      if (e.touches.length !== 1) return;
      move(e.touches[0].clientX, e.touches[0].clientY);
    }

    function onTouchEnd() {
      end();
    }

    const el = gl.domElement;

    el.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd);

    return () => {
      el.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);

      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
    };
  }, [camera, gl]);

  return null;
}

const GALLERY_VIEWPOINTS = [
  { id: "center", position: [0, 2.05, 5] },
  { id: "front", position: [0, 2.05, -2.8] },
  { id: "back", position: [0, 2.05, 12.8] },
  { id: "left", position: [-7.2, 2.05, 5] },
  { id: "right", position: [7.2, 2.05, 5] },
  { id: "frontLeft", position: [-6.2, 2.05, -2.2] },
  { id: "frontRight", position: [6.2, 2.05, -2.2] },
  { id: "backLeft", position: [-6.2, 2.05, 12.2] },
  { id: "backRight", position: [6.2, 2.05, 12.2] },
];

function StreetViewControls({ currentPointId, targetPointId }) {
  const { camera } = useThree();

  useEffect(() => {
    const startPoint = GALLERY_VIEWPOINTS.find(
      (point) => point.id === currentPointId
    );

    if (!startPoint) return;

    camera.position.set(...startPoint.position);
    camera.rotation.order = "YXZ";
  }, [camera, currentPointId]);

  useFrame(() => {
    const targetPoint = GALLERY_VIEWPOINTS.find(
      (point) => point.id === targetPointId
    );

    if (!targetPoint) return;

    camera.position.lerp(
      new THREE.Vector3(...targetPoint.position),
      0.06
    );
  });

  return null;
}

function FloorArrow({ point, onMove }) {
  return (
    <group
      position={[point.position[0], -1.96, point.position[2]]}
      rotation={[-Math.PI / 2, 0, 0]}
      onClick={(e) => {
        e.stopPropagation();
        onMove(point.id);
      }}
    >
      <mesh>
        <circleGeometry args={[0.42, 32]} />
        <meshBasicMaterial
  color="#59452f"
  transparent
  opacity={0.85}
/>
      </mesh>

      <mesh position={[0, 0.18, 0.01]}>
        <coneGeometry args={[0.18, 0.38, 3]} />
        <meshBasicMaterial color="#fff6dc" />
      </mesh>
    </group>
  );
}

function goHome() {
  window.dispatchEvent(new Event("startFadeOut"));

  setTimeout(() => {
    window.location.href = "/";
  }, 450);
}

const HOME_DOUBLE_CLICK_DELAY = 350;
let lastHomeClickTime = 0;

function handleHomeDoorClick() {
  const now = Date.now();

  if (now - lastHomeClickTime <= HOME_DOUBLE_CLICK_DELAY) {
    lastHomeClickTime = 0;
    goHome();
  } else {
    lastHomeClickTime = now;
  }
}

function InfoWallLogo({ room = "Identity", onSponsorClick }) {
  const logoTexture = useTexture(logoImage);

  return (
  <>
    <mesh
      position={[10, 5.5, 19.88]}
      rotation={[0, Math.PI, 0]}
    >
      <planeGeometry args={[5.5, 2.75]} />
      <meshBasicMaterial
        map={logoTexture}
        transparent
      />
    </mesh>

    <Text
      position={[12, 3.65, 19.87]}
      rotation={[0, Math.PI, 0]}
      fontSize={0.42}
      color="#4f4638"
      anchorX="left"
      anchorY="middle"
    >
      {`${room.toUpperCase()} ROOM`}
    </Text>

    <Text
  position={[12, 2.85, 19.87]}
  rotation={[0, Math.PI, 0]}
  fontSize={0.30}
  color="#403526"
  anchorX="left"
  anchorY="top"
  maxWidth={7}
  lineHeight={1.45}
>
  {{
    Identity:
      "Share a photograph that represents your identity, roots, culture, traditions, or a place that tells your story.",
    Love:
      "Celebrate love in all its forms: family, friends, pets, meaningful relationships, and the passions closest to your heart.",
    Creativity:
      "Express your imagination through art, photography, drawings, and original creative works that reflect your unique vision."
  }[room] || ""}
</Text>

    <Text
  position={[12, 1.15, 19.87]}
  rotation={[0, Math.PI, 0]}
  fontSize={0.19}
  color="#8a6a2f"
  anchorX="left"
  anchorY="middle"
>
  Explore. Discover. Be part of the story.
</Text>

        {/* ROOM PRICING PANEL */}
    <group
      position={[8.5, -0.65, 19.78]}
      rotation={[0, Math.PI, 0]}
    >
      {/* PREMIUM GOLD FRAME */}
<mesh position={[0, 0, -0.015]}>
  <planeGeometry args={[5.6, 1.35]} />
  <meshBasicMaterial color="#b98942" />
</mesh>

{/* DARK PREMIUM PANEL */}
<mesh position={[0, 0, 0]}>
  <planeGeometry args={[5.46, 1.21]} />
  <meshBasicMaterial color="#1b1712" />
</mesh>

      <Text
        position={[0, 0.35, 0.03]}
        fontSize={0.22}
        color="#d7b56d"
        anchorX="center"
      >
        YOUR PLACE IN THE MOSAIC
      </Text>

      <Text
        position={[0, -0.02, 0.03]}
        fontSize={0.32}
        color="#ffffff"
        anchorX="center"
      >
        {room === "Creativity" ? "€10" : "€5"} EARLY ACCESS
      </Text>

      <Text
        position={[0, -0.38, 0.03]}
        fontSize={0.18}
        color="#c7b99f"
        anchorX="center"
      >
        {room === "Creativity"
          ? "Standard price: €20"
          : "Standard price: €15"}
      </Text>
    </group>

    <group
  position={[-7, 5.8, 19.86]}
  rotation={[0, Math.PI, 0]}
  scale={[1, 0.65, 1]}
>
  <SponsorPanel
    placement={`${String(room).toLowerCase()}-top-left`}
    label="PARTNER SPACE"
    layout="vertical"
    onSponsorClick={onSponsorClick}
  />
</group>

      <group
  position={[-10.5, 5.8, 19.86]}
  rotation={[0, Math.PI, 0]}
  scale={[1, 0.65, 1]}
>
  <SponsorPanel
    placement={`${String(room).toLowerCase()}-top-right`}
    label="PARTNER SPACE"
    layout="vertical"
    onSponsorClick={onSponsorClick}
  />
</group>

    <group
  position={[-7, 1.3, 19.86]}
  rotation={[0, Math.PI, 0]}
  scale={[0.72, 0.65, 1]}
>
  <SponsorPanel
    placement={`${String(room).toLowerCase()}-bottom-left`}
    label="PARTNER SPACE"
    layout="vertical"
    onSponsorClick={onSponsorClick}
  />
</group>

    {/* HOME — Wood051 architectural door, shared by all three Gallery v2 rooms. */}
    <group
      position={[-10.5, 0.83, 19.84]}
      rotation={[0, Math.PI, 0]}
      onClick={(e) => {
        e.stopPropagation();
        handleHomeDoorClick();
      }}
      onPointerOver={() => {
        document.body.style.cursor = "pointer";
      }}
      onPointerOut={() => {
        document.body.style.cursor = "default";
      }}
    >
      {/* Walnut backing and frame. Base is at floor level Y=-2. */}
      <mesh position={[0, 0, -0.32]}>
        <boxGeometry args={[3.28, 5.66, 0.045]} />
        <HomeWalnutMaterial roughness={0.82} />
      </mesh>
      {[-1.34, 1.34].map((x) => (
        <mesh key={`home-jamb-${x}`} position={[x, 0, 0.035]}>
          <boxGeometry args={[0.38, 5.60, 0.14]} />
          <HomeWalnutMaterial roughness={0.82} />
        </mesh>
      ))}
      {[-1.43, 1.43].map((x) => (
        <mesh key={`home-lip-${x}`} position={[x, 0, 0.16]}>
          <boxGeometry args={[0.30, 5.54, 0.075]} />
          <HomeWalnutMaterial roughness={0.82} />
        </mesh>
      ))}
      <mesh position={[0, 2.68, 0.035]}>
        <boxGeometry args={[3.18, 0.25, 0.14]} />
        <HomeWalnutMaterial roughness={0.82} />
      </mesh>
      <mesh position={[0, -0.015, 0.02]}>
        <boxGeometry args={[2.70, 5.27, 0.085]} />
        <HomeWalnutMaterial roughness={0.78} />
      </mesh>
      <mesh position={[0, -2.70, 0.085]}>
        <boxGeometry args={[3.06, 0.16, 0.16]} />
        <HomeWalnutMaterial roughness={0.84} />
      </mesh>
      {[-1.16, 1.16].map((y) => (
        <group key={`home-panel-${y}`}>
          <mesh position={[0, y, 0.077]}>
            <boxGeometry args={[2.24, 2.11, 0.014]} />
            <HomeWalnutMaterial tint="#b5a79d" roughness={0.86} />
          </mesh>
          <mesh position={[0, y, 0.087]}>
            <boxGeometry args={[2.08, 1.95, 0.014]} />
            <HomeWalnutMaterial roughness={0.72} />
          </mesh>
        </group>
      ))}
      {/* Brushed brass lever and upper gold detail. */}
      <mesh position={[0.99, -0.18, 0.107]}>
        <boxGeometry args={[0.09, 0.31, 0.023]} />
        <meshStandardMaterial color="#ae8950" metalness={0.76} roughness={0.36} />
      </mesh>
      <mesh position={[0.89, -0.12, 0.137]}>
        <boxGeometry args={[0.25, 0.045, 0.048]} />
        <meshStandardMaterial color="#c4a16a" metalness={0.76} roughness={0.32} />
      </mesh>
      <mesh position={[0, 2.45, 0.108]}>
        <boxGeometry args={[2.13, 0.023, 0.012]} />
        <meshStandardMaterial color="#d7b56d" roughness={0.6} metalness={0.1} />
      </mesh>
      {/* Premium HOME plaque, black with gold border and details. */}
      <group position={[0, 3.40, 0.28]}>
        <mesh position={[0, 0, -0.03]}>
          <boxGeometry args={[3.35, 0.78, 0.12]} />
          <meshStandardMaterial color="#8b6428" emissive="#d7b56d" emissiveIntensity={0.22} metalness={0.55} roughness={0.3} />
        </mesh>
        <mesh position={[0, 0, 0.04]}>
          <boxGeometry args={[3.15, 0.58, 0.10]} />
          <meshStandardMaterial color="#120b05" roughness={0.48} metalness={0.18} />
        </mesh>
        {[-1.36, 1.36].map((x) => (
          <mesh key={`home-plaque-line-${x}`} position={[x, 0, 0.11]}>
            <boxGeometry args={[0.18, 0.025, 0.025]} />
            <meshStandardMaterial color="#d7b56d" emissive="#d7b56d" emissiveIntensity={0.45} />
          </mesh>
        ))}
        <Text position={[0, 0, 0.12]} fontSize={0.27} color="#f2c879" anchorX="center" anchorY="middle" letterSpacing={0.12}>
          HOME
        </Text>
      </group>
    </group>
  </>
);
}

export default function GalleryWall3DPrototype({
  room = "Identity",
  user,
  onLoginRequest,
  onPhotoSelect,
}) {
  const [sectionNumber, setSectionNumber] = useState(1);
  const [viewNumber, setViewNumber] = useState(1);
  const [sectionInput, setSectionInput] = useState("1");
  const [viewInput, setViewInput] = useState("1");
  const [currentPointId] = useState("center");
  const [targetPointId, setTargetPointId] = useState("center");
  const [selectedSlot, setSelectedSlot] = useState(null);
  const [selectedSponsor, setSelectedSponsor] = useState(null);
  const [reservationCreated, setReservationCreated] = useState(false);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [checkoutError, setCheckoutError] = useState("");
  const checkoutBusyRef = useRef(false);
  const checkoutReservationRef = useRef(null);
  const frontLightTarget = useRef(new THREE.Object3D()).current;
  const leftLightTarget = useRef(new THREE.Object3D()).current;
const rightLightTarget = useRef(new THREE.Object3D()).current;
  
    return (
    <div
      style={{
        width: "100vw",
        height: "100vh",
        background: "#111",
      }}
    >
      <Canvas camera={{ position: [0, 2.05, 5], fov: 50 }}>
        <StreetViewLookControls />
        <InfoWallLogo
  room={room}
  onSponsorClick={setSelectedSponsor}
/>
        
        <StreetViewControls
        currentPointId={currentPointId}
        targetPointId={targetPointId}
        />

        {GALLERY_VIEWPOINTS  
  .map((point) => (
    <FloorArrow
      key={point.id}
      point={point}
      onMove={(id) => {
        setTargetPointId(id);
      }}
    />
  ))}
                
        <ambientLight intensity={0.4} />
        <directionalLight
          position={[4, 6, 4]}
          intensity={0.8}
        />

        {/* PREMIUM MUSEUM LIGHTING */}
<hemisphereLight
  args={["#ffffff", "#d8cbb7", 0.6]}
/>

<pointLight
  position={[0, 6.5, 5]}
  intensity={25}
  distance={24}
  decay={2}
  color="#fff4df"
/>

        <primitive
  object={frontLightTarget}
  position={[0, 3, -10]}
/>

        {/* PREMIUM PHOTO WALL LIGHTING — FRONT */}
<spotLight
  position={[0, 7, -4]}
  target={frontLightTarget}
  angle={0.85}
penumbra={1}
  intensity={35}
  distance={18}
  decay={2}
  color="#fffaf0"
/>

        {/* PREMIUM PHOTO WALL LIGHTING — LEFT */}
<primitive
  object={leftLightTarget}
  position={[-15, 3, 5]}
/>
<spotLight
  position={[-9, 7, 5]}
  target={leftLightTarget}
  angle={0.85}
  penumbra={1}
  intensity={35}
  distance={18}
  decay={2}
  color="#fffaf0"
/>

{/* PREMIUM PHOTO WALL LIGHTING — RIGHT */}
<primitive
  object={rightLightTarget}
  position={[15, 3, 5]}
/>
<spotLight
  position={[9, 7, 5]}
  target={rightLightTarget}
  angle={0.85}
  penumbra={1}
  intensity={35}
  distance={18}
  decay={2}
  color="#fffaf0"
/>

        <GalleryWall3D
  key={sectionNumber}
  room={room}
  sectionNumber={sectionNumber}
  viewNumber={viewNumber}
  setViewNumber={setViewNumber}
  onEmptySlotClick={setSelectedSlot}
  onPhotoSelect={onPhotoSelect}
  selectedSlot={selectedSlot}
/>

        {/* PREMIUM MUSEUM BASEBOARD */}
<group>
  {/* Front and Info Wall */}
  {[-10, 20].map((z) => (
    <mesh
      key={`baseboard-z-${z}`}
      position={[0, -1.91, z]}
    >
      <boxGeometry args={[30, 0.16, 0.10]} />
      <meshStandardMaterial
        color="#a88955"
        metalness={0.45}
        roughness={0.4}
      />
    </mesh>
  ))}

  {/* Left and Right Walls */}
  {[-15, 15].map((x) => (
    <mesh
      key={`baseboard-x-${x}`}
      position={[x, -1.91, 5]}
    >
      <boxGeometry args={[0.10, 0.16, 30]} />
      <meshStandardMaterial
        color="#a88955"
        metalness={0.45}
        roughness={0.4}
      />
    </mesh>
  ))}
</group>

        {/* PREMIUM MUSEUM FLOOR */}
<PremiumOakFloor />

        {/* PREMIUM MUSEUM CEILING */}
<PremiumPlasterCeiling />

        {/* PREMIUM CEILING LED STRIPS */}
{[-5, 5].map((x) => (
  <group key={x}>
    {/* Recessed dark frame */}
    <mesh
      position={[x, 7.975, 5]}
      rotation={[Math.PI / 2, 0, 0]}
    >
      <planeGeometry args={[0.28, 22]} />
      <meshBasicMaterial
        color="#b8aa92"
        side={THREE.DoubleSide}
      />
    </mesh>

    {/* Warm LED surface */}
    <mesh
      position={[x, 7.96, 5]}
      rotation={[Math.PI / 2, 0, 0]}
    >
      <planeGeometry args={[0.16, 21.8]} />
      <meshBasicMaterial
        color="#fff3d8"
        toneMapped={false}
        side={THREE.DoubleSide}
      />
    </mesh>
  </group>
))}

        {/* PREMIUM CEILING PERIMETER TRIM */}
<group>
  {/* Front and back bronze profiles */}
  {[-10, 20].map((z) => (
    <mesh key={`trim-z-${z}`} position={[0, 7.94, z]}>
      <boxGeometry args={[30, 0.10, 0.10]} />
      <meshStandardMaterial
        color="#a88955"
        metalness={0.45}
        roughness={0.4}
      />
    </mesh>
  ))}

  {/* Left and right bronze profiles */}
  {[-15, 15].map((x) => (
    <mesh key={`trim-x-${x}`} position={[x, 7.94, 5]}>
      <boxGeometry args={[0.10, 0.10, 30]} />
      <meshStandardMaterial
        color="#a88955"
        metalness={0.45}
        roughness={0.4}
      />
    </mesh>
  ))}
</group>

        {/* INFO WALL — PREMIUM PLASTER */}
<PremiumPlasterInfoWall />

        {/* PREMIUM SECTION / VIEW DISPLAY */}
<group
  position={[0, 4.8, 19.94]}
  rotation={[0, Math.PI, 0]}
>

    {/* PREMIUM MUSEUM FRAME */}
  <mesh position={[0, -1.1, -0.025]}>
    <planeGeometry args={[7.8, 4.9]} />
    <meshStandardMaterial
      color="#a98245"
      metalness={0.55}
      roughness={0.35}
    />
  </mesh>

  <mesh position={[0, -1.1, -0.015]}>
    <planeGeometry args={[7.68, 4.78]} />
    <meshStandardMaterial
      color="#e8e3d8"
      roughness={0.85}
    />
  </mesh>
  
  <Text
    position={[0, 0.45, 0.02]}
    fontSize={0.22}
    color="#a67c3d"
    anchorX="center"
    anchorY="middle"
  >
    YOU ARE EXPLORING
  </Text>

  <Text
    position={[0, -0.15, 0.02]}
    fontSize={0.72}
    color="#403526"
    anchorX="center"
    anchorY="middle"
  >
    {`SECTION ${sectionNumber}`}
  </Text>

  <Text
    position={[0, -0.85, 0.02]}
    fontSize={0.46}
    color="#8a642f"
    anchorX="center"
    anchorY="middle"
  >
    {`VIEW ${viewNumber} / ${sectionNumber === 1667 ? 4 : 5}`}
  </Text>

  {/* PREMIUM GOLD DIVIDER */}
<mesh position={[0, -1.55, 0.025]}>
  <planeGeometry args={[4.8, 0.025]} />
  <meshBasicMaterial color="#b98942" />
</mesh>
  
</group>

        <Html
  position={[0, 2.35, 19.9]}
  rotation={[0, Math.PI, 0]}
  transform
  distanceFactor={8}
  zIndexRange={[1, 0]}        
>
  <div
    style={{
      display: "flex",
      alignItems: "center",
      gap: "10px",
      padding: "10px 14px",
      background: "rgba(25, 20, 15, 0.88)",
      border: "1px solid #b98942",
      borderRadius: "6px",
      color: "#f2c879",
      fontFamily: "Arial, sans-serif",
      whiteSpace: "nowrap",
    }}
  >
    <span>SECTION</span>

    <input
      type="number"
      min="1"
      max="1667"
      value={sectionInput}
      onChange={(e) => {
  const value = e.target.value;

  if (
    value === "" ||
    (/^\d{1,4}$/.test(value) &&
      Number(value) >= 1 &&
      Number(value) <= 1667)
  ) {
    setSectionInput(value);
  }
}}
      style={{
        width: "70px",
        padding: "6px",
        border: "1px solid #b98942",
        borderRadius: "4px",
        background: "#f7f5ef",
        color: "#222",
        textAlign: "center",
      }}
    />

    <span>VIEW</span>
    <input
  type="number"
  min="1"
  max={sectionNumber === 1667 ? 4 : 5}
  value={viewInput}
  onChange={(e) => {
  const value = e.target.value;

  if (value === "" || /^[1-5]$/.test(value)) {
    setViewInput(value);
  }
}}
  style={{
    width: "50px",
    padding: "6px",
    border: "1px solid #b98942",
    borderRadius: "4px",
    background: "#f7f5ef",
    color: "#222",
    textAlign: "center",
  }}
/>

    <button
  type="button"
      onClick={() => {
  const nextSection = Number(sectionInput);
  const nextView = Number(viewInput);

  if (!nextSection || !nextView) return;

  const maxView = nextSection === 1667 ? 4 : 5;

  if (
    nextSection < 1 ||
    nextSection > 1667 ||
    nextView < 1 ||
    nextView > maxView
  ) {
    return;
  }

  setSectionNumber(nextSection);
  setViewNumber(nextView);
}}
  style={{
    padding: "6px 12px",
    border: "1px solid #b98942",
    borderRadius: "4px",
    background: "#b98942",
    color: "#17130f",
    fontWeight: "700",
    cursor: "pointer",
  }}
>
  GO
</button>
  </div>
</Html>
            </Canvas>

      <AppDialog
  open={!!selectedSlot}
  icon="✦"
  title={user ? "Reserve This Position" : "Claim This Position"}
  message={
  user
    ? `${room.toUpperCase()} ROOM
${selectedSlot?.wall ?? ""} Wall · Section ${selectedSlot?.sectionNumber ?? ""} · View ${selectedSlot?.viewNumber ?? ""}
Position ${selectedSlot?.slotNumber ?? ""}

${checkoutError || "Would you like to reserve this position?"}`
    : "Sign in to reserve this position and become part of The Human Mosaic."
}
  confirmText={
  user
    ? checkoutLoading
      ? "Opening secure checkout..."
      : reservationCreated
        ? "Retry secure checkout"
        : "Continue"
    : "Login"
}
  confirmDisabled={!!user && checkoutLoading}
  cancelText="Close"
  onCancel={async () => {
    if (checkoutBusyRef.current) return;
    checkoutBusyRef.current = true;
    setCheckoutLoading(true);
    try {
      const attempt = checkoutReservationRef.current;
      // Only a positively identified NEW reservation, before any checkout
      // request, may be released here. The RPC checks registry and ledger
      // under the slot lock, even if another tab has started checkout.
      if (
        attempt &&
        attempt.userId === user?.id &&
        attempt.slotCode === selectedSlot?.slotCode &&
        attempt.reservationStatus === "reserved" &&
        !attempt.checkoutAttempted
      ) {
        getCheckoutApiUrl("create");
        const { data, error } = await supabase.rpc(
          "release_unregistered_checkout_slot",
          {
            p_slot_code: attempt.slotCode,
            p_reservation_id: attempt.reservationId,
          }
        );
        if (error || data !== true) {
          throw new Error("Reservation release could not be confirmed.");
        }
      }
      // Never erase recovery state or release after an uncertain checkout.
      checkoutReservationRef.current = null;
      setReservationCreated(false);
      setCheckoutError("");
      setSelectedSlot(null);
    } catch {
      setCheckoutError(
        "The reservation could not be safely released. Retry this same position or close the museum and recover your checkout later."
      );
    } finally {
      checkoutBusyRef.current = false;
      setCheckoutLoading(false);
    }
  }}
  onConfirm={async () => {
    if (checkoutBusyRef.current) return;

    if (!user) {
      checkoutReservationRef.current = null;
      setReservationCreated(false);
      setCheckoutError("");
      setSelectedSlot(null);
      onLoginRequest?.();
      return;
    }

    checkoutBusyRef.current = true;
    setCheckoutLoading(true);
    setCheckoutError("");
    let redirecting = false;
    let message = "Unable to open secure checkout. Retry this same position; do not make a new payment while its status is uncertain.";

    try {
      // Preview/local must not reserve a LIVE slot or contact checkout.
      if (!isCheckoutAvailable()) {
        message = "Secure checkout is unavailable in this environment. Please use the official museum.";
        throw new Error("Checkout origin blocked");
      }
      const endpoint = getCheckoutApiUrl("create");
      const slotCode = selectedSlot?.slotCode;
      const checkoutWall = `${selectedSlot?.wall} Wall`;
      const checkoutSection = `S${selectedSlot?.sectionNumber}`;
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

      if (typeof slotCode !== "string" || !slotCode || !uuid.test(user.id || "")) {
        throw new Error("Missing checkout identity");
      }

      const { data: { session } = {}, error: sessionError } =
        await supabase.auth.getSession();
      if (sessionError || !session?.access_token || session.user?.id !== user.id) {
        message = "Please sign in again before continuing.";
        throw new Error("Checkout identity changed");
      }

      const matchesPosition = (state) =>
        state?.userId === user.id &&
        state.slotCode === slotCode &&
        state.room === room &&
        state.wall === checkoutWall &&
        state.section === checkoutSection &&
        state.checkoutFlow === "gallery" &&
        uuid.test(state.reservationId || "") &&
        /^R\d+-C\d+$/.test(state.spot || "");

      // Retain a pending same-tab recovery record instead of overwriting it
      // with another position or a different checkout flow. The backend,
      // not sessionStorage, remains the authority for reservation ownership.
      const storageKey = "thm_app_checkout";
      const raw = sessionStorage.getItem(storageKey);
      const saved = raw ? JSON.parse(raw) : null;
      const now = Date.now();
      const savedIsRecent = saved &&
        (!Number.isSafeInteger(saved.savedAt) ||
          saved.savedAt > now ||
          now - saved.savedAt < 35 * 60 * 1000 ||
          (Number.isSafeInteger(saved.expiresAt) && saved.expiresAt * 1000 > now));

      if (savedIsRecent && !matchesPosition(saved)) {
        message = "Another checkout or memory upload is waiting for recovery. Complete it before choosing a new position.";
        throw new Error("Prior checkout recovery required");
      }

      let attempt = checkoutReservationRef.current;
      if (attempt && !matchesPosition(attempt)) {
        throw new Error("Checkout position changed");
      }

      if (!attempt) {
        const { data, error } = await supabase.rpc("reserve_checkout_slot", {
          p_slot_code: slotCode,
        });
        if (error || !Array.isArray(data) || data.length !== 1) {
          throw new Error("Reservation was not confirmed");
        }
        const reserved = data[0];
        if (
          !["reserved", "existing"].includes(reserved?.reservation_status) ||
          reserved.status !== "reserved" ||
          reserved.reserved_by !== user.id ||
          reserved.slot_code !== slotCode ||
          reserved.room !== room ||
          reserved.wall !== checkoutWall ||
          reserved.section !== checkoutSection ||
          !uuid.test(reserved.reservation_id || "") ||
          !Number.isSafeInteger(reserved.row_number) || reserved.row_number < 0 ||
          !Number.isSafeInteger(reserved.col_number) || reserved.col_number < 0 ||
          reserved.spot !== `R${reserved.row_number}-C${reserved.col_number}`
        ) {
          throw new Error("Reservation identity mismatch");
        }
        const resumed = savedIsRecent && matchesPosition(saved);
        if (resumed && saved.reservationId !== reserved.reservation_id) {
          throw new Error("Previous reservation changed");
        }
        attempt = {
          userId: user.id,
          room: reserved.room,
          wall: reserved.wall,
          section: reserved.section,
          spot: reserved.spot,
          slotCode: reserved.slot_code,
          reservationId: reserved.reservation_id,
          reservationStatus: reserved.reservation_status,
          checkoutFlow: "gallery",
          // Do not extend the recovery window on retries.
          savedAt: resumed && Number.isSafeInteger(saved.savedAt)
            ? saved.savedAt
            : now,
          checkoutAttempted: Boolean(
            reserved.reservation_status === "existing" ||
            (resumed && saved.checkoutAttempted)
          ),
          ...(resumed && saved.sessionId ? { sessionId: saved.sessionId } : {}),
          ...(resumed && saved.checkoutId ? { checkoutId: saved.checkoutId } : {}),
          ...(resumed && saved.expiresAt ? { expiresAt: saved.expiresAt } : {}),
        };
        checkoutReservationRef.current = attempt;
        setReservationCreated(true);
      }

      if (savedIsRecent && saved.reservationId !== attempt.reservationId) {
        throw new Error("Stored reservation changed");
      }

      // Persist before the request. If storage is unavailable, no checkout
      // request is sent. Once attempted, retain the exact ID even on errors.
      const attempted = { ...attempt, checkoutAttempted: true };
      sessionStorage.setItem(storageKey, JSON.stringify(attempted));
      checkoutReservationRef.current = attempted;

      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          room: attempted.room,
          wall: attempted.wall,
          section: attempted.section,
          spot: attempted.spot,
          slotCode: attempted.slotCode,
          reservationId: attempted.reservationId,
          checkoutFlow: "gallery",
        }),
      });
      if (!response.ok) throw new Error("Checkout request not confirmed");
      const result = await response.json();
      const redirect = readCheckoutRedirect(result);
      if (
        result.reservationId !== attempted.reservationId ||
        result.checkoutFlow !== "gallery" ||
        !uuid.test(result.checkoutId || "") ||
        (attempted.checkoutId && attempted.checkoutId !== result.checkoutId) ||
        (attempted.sessionId && attempted.sessionId !== redirect.sessionId)
      ) {
        throw new Error("Checkout response identity mismatch");
      }

      const completed = {
        ...attempted,
        checkoutId: result.checkoutId,
        sessionId: redirect.sessionId,
        expiresAt: redirect.expiresAt,
      };
      sessionStorage.setItem(storageKey, JSON.stringify(completed));
      checkoutReservationRef.current = completed;
      window.location.assign(redirect.url);
      redirecting = true;
    } catch {
      setCheckoutError(message);
    } finally {
      if (!redirecting) {
        checkoutBusyRef.current = false;
        setCheckoutLoading(false);
      }
    }
  }}
/>

      <SponsorModal
        sponsor={selectedSponsor}
        onClose={() => setSelectedSponsor(null)}
      />

    </div>
  );
}

