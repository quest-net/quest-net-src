import * as THREE from "three";
import { THREE_D_SKY_DISC } from "./threeDMapConstants";

// A plane tangent to the sky at unit distance. Its transform encodes direction
// and angular radius, so camera translation and the size of the map drop out.
export class CelestialDisc extends THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> {
	constructor() {
		super(new THREE.PlaneGeometry(4, 4), new THREE.ShaderMaterial({
			uniforms: {
				tint: { value: new THREE.Color() },
				strength: { value: 0 },
			},
			vertexShader: `
				varying vec2 discCoord;
				void main() {
					discCoord = position.xy;
					vec3 sky = (modelMatrix * vec4(position, 1.0)).xyz;
					vec4 clip = projectionMatrix * vec4(mat3(viewMatrix) * sky, 1.0);
					// Orthographic rays are parallel: omit the sky disc in the tactical view.
					gl_Position = projectionMatrix[2][3] == 0.0
						? vec4(2.0, 2.0, 2.0, 1.0) : clip.xyww;
				}
			`,
			fragmentShader: `
				uniform vec3 tint;
				uniform float strength;
				varying vec2 discCoord;
				void main() {
					float r = length(discCoord);
					float edge = fwidth(r);
					float face = 1.0 - smoothstep(1.0 - edge, 1.0 + edge, r);
					float halo = pow(max(0.0, 1.0 - max(r - 1.0, 0.0)), 3.0);
					float alpha = mix(halo * ${THREE_D_SKY_DISC.HALO_OPACITY.toFixed(2)} * strength, 1.0, face);
					float limb = sqrt(max(0.0, 1.0 - r * r));
					vec3 radiance = tint * (${THREE_D_SKY_DISC.BRIGHTNESS_FLOOR.toFixed(2)} + strength)
						* (1.0 + ${THREE_D_SKY_DISC.LIMB_BRIGHTENING.toFixed(2)} * limb);
					gl_FragColor = vec4(radiance, min(1.0, alpha) * smoothstep(0.0, 0.15, strength));
					#include <colorspace_fragment>
				}
			`,
			transparent: true,
			depthWrite: false,
		}));
		this.name = "Celestial disc";
		this.frustumCulled = false;
		// Depth-test at the far plane, then allow translucent terrain to blend over the sky.
		this.renderOrder = -Infinity;
		this.visible = false;
	}

	setLight(light: THREE.DirectionalLight): void {
		const strength = light.intensity / Math.PI;
		this.visible = strength > 0;
		this.position.subVectors(light.position, light.target.position).normalize();
		this.lookAt(0, 0, 0);
		const radiusDegrees = Math.min(
			THREE_D_SKY_DISC.RADIUS_BASE_DEG + THREE_D_SKY_DISC.RADIUS_PER_SQRT_STRENGTH_DEG * Math.sqrt(strength),
			THREE_D_SKY_DISC.RADIUS_MAX_DEG
		);
		this.scale.setScalar(Math.tan(THREE.MathUtils.degToRad(radiusDegrees)));
		this.material.uniforms.tint.value.copy(light.color);
		this.material.uniforms.strength.value = strength;
	}

	dispose(): void {
		this.removeFromParent();
		this.geometry.dispose();
		this.material.dispose();
	}
}
